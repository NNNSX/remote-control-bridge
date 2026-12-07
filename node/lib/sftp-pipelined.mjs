// Concurrent sliding-window SFTP transfer engines.
//
// ssh2's createReadStream/createWriteStream are stop-and-wait (one in-flight
// 32 KiB frame); over a 30-50ms RTT link that caps throughput at ~1 MB/s.
// These engines keep up to `concurrency` frames in flight with offset-addressed
// sftp.read/sftp.write calls, bounding memory to ~2 * concurrency * chunkSize.
// Progress callbacks drive the caller's stall watchdogs.

const DEFAULT_CHUNK = 32768;
const DEFAULT_CONCURRENCY = 24;

class Waiters {
  #set = new Set();
  wait() { return new Promise((resolve) => this.#set.add(resolve)); }
  notify() { for (const resolve of [...this.#set]) resolve(); this.#set.clear(); }
}

function isFailed(cause) { return cause !== null && cause !== undefined; }

async function sinkWrite(sink, buffer) {
  // Check before AND after write: a sink destroyed while we were backed up has
  // already fired close/error, so listeners attached now would never resolve.
  if (sink.destroyed || sink.writableEnded) throw new Error("sink closed mid-transfer");
  sink.write(buffer);
  if (sink.destroyed || sink.writableEnded) throw new Error("sink closed mid-transfer");
  if (!sink.writableNeedDrain) return;
  await new Promise((resolve) => {
    const done = () => { sink.off("drain", done); sink.off("close", done); sink.off("error", done); resolve(); };
    sink.once("drain", done); sink.once("close", done); sink.once("error", done);
  });
  if (sink.destroyed || sink.writableEnded) throw new Error("sink closed mid-transfer");
}

export async function sftpWritePipelined(sftp, handle, source, { startOffset = 0, concurrency = DEFAULT_CONCURRENCY, chunkSize = DEFAULT_CHUNK, onProgress = null } = {}) {
  const frames = [];
  let producerDone = false;
  let failure = null;
  let offset = startOffset;
  const space = new Waiters();
  const work = new Waiters();
  const HIGH_WATER = Math.max(4, concurrency * 2);

  const producer = (async () => {
    try {
      for await (const chunk of source) {
        let index = 0;
        while (index < chunk.length) {
          frames.push(chunk.subarray(index, Math.min(index + chunkSize, chunk.length)));
          index += chunkSize;
          if (frames.length >= HIGH_WATER) {
            // Wake workers BEFORE sleeping: a single source chunk larger than
            // HIGH_WATER * chunkSize would otherwise fill the queue while every
            // worker sleeps on an empty queue — permanent deadlock.
            work.notify();
            await space.wait();
          }
          if (isFailed(failure)) return;
        }
        work.notify();
      }
      producerDone = true;
      work.notify();
    } catch (error) {
      failure = failure || error;
      producerDone = true;
      work.notify();
    } finally { space.notify(); }
  })();

  const worker = async () => {
    while (true) {
      if (isFailed(failure)) throw failure;
      if (!frames.length) {
        if (producerDone) return;
        await work.wait();
        continue;
      }
      const frame = frames.shift();
      const at = offset;
      offset += frame.length;
      space.notify();
      try {
        await new Promise((resolve, reject) => sftp.write(handle, frame, 0, frame.length, at, (error) => error ? reject(error) : resolve()));
      } catch (error) {
        failure = failure || error;
        // Kill the source now: the producer may be awaiting the next chunk of a
        // stalled request and would otherwise hang until the stall watchdog.
        try { source.destroy?.(failure); } catch {}
        // Wake the producer (blocked on a full queue) and sibling workers before
        // exiting, or the failure never propagates and everyone deadlocks.
        space.notify();
        work.notify();
        throw failure;
      }
      try { onProgress?.(frame.length); } catch {}
    }
  };

  const workers = Array.from({ length: concurrency }, () => worker());
  const settled = await Promise.allSettled([producer, ...workers]);
  try { source.destroy?.(); } catch {}
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
  if (isFailed(failure)) throw failure;
  return offset - startOffset;
}

export async function sftpReadPipelined(sftp, handle, sink, { startOffset = 0, length, concurrency = DEFAULT_CONCURRENCY, chunkSize = DEFAULT_CHUNK, onProgress = null } = {}) {
  if (!Number.isFinite(length) || length < 0) throw new Error("sftpReadPipelined requires a finite length");
  const end = startOffset + length;
  let issued = startOffset;
  let writeCursor = startOffset;
  let inFlight = 0;
  let failure = null;
  const done = new Map();
  const gate = new Waiters();

  const issuer = (async () => {
    while (issued < end && !isFailed(failure)) {
      if (inFlight >= concurrency || done.size >= concurrency) { await gate.wait(); continue; }
      const span = Math.min(chunkSize, end - issued);
      const at = issued;
      issued += span;
      inFlight++;
      const buffer = Buffer.alloc(span);
      // SFTP reads may return fewer bytes than requested; keep filling the same
      // slot until the full span is read, or a partial buffer would punch a
      // silent hole into the written stream.
      (async () => {
        try {
          let filled = 0;
          while (filled < span) {
            const count = await new Promise((resolve, reject) => sftp.read(handle, buffer, filled, span - filled, at + filled, (error, bytesRead) => error ? reject(error) : resolve(bytesRead)));
            if (!count) throw new Error(`unexpected EOF at offset ${at + filled}`);
            filled += count;
          }
          done.set(at, buffer);
        } catch (error) {
          failure = failure || error;
        } finally {
          inFlight--;
          gate.notify();
        }
      })();
    }
  })();

  const writer = (async () => {
    try {
      while (writeCursor < end && !isFailed(failure)) {
        if (sink.destroyed || sink.writableEnded) throw new Error("sink closed mid-transfer");
        const buffer = done.get(writeCursor);
        if (!buffer) {
          if (issued >= end && inFlight === 0) throw new Error(`transfer hole at offset ${writeCursor}`);
          await gate.wait();
          continue;
        }
        done.delete(writeCursor);
        await sinkWrite(sink, buffer);
        if (sink.destroyed) throw new Error("sink closed mid-transfer");
        writeCursor += buffer.length;
        try { onProgress?.(buffer.length); } catch {}
        gate.notify();
      }
    } catch (error) {
      failure = failure || error;
      // Wake the issuer (possibly blocked on a full done-map) before exiting,
      // or the failure never propagates and everyone deadlocks.
      gate.notify();
      throw failure;
    }
  })();

  const settled = await Promise.allSettled([issuer, writer]);
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
  if (isFailed(failure)) throw failure;
  if (writeCursor !== end) throw new Error(`short transfer: wrote ${writeCursor - startOffset} of ${length} bytes`);
  return writeCursor - startOffset;
}
