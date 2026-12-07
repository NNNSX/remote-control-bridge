import net from "node:net";
import dns from "node:dns";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_PENDING_BYTES = 1024 * 1024;

function writeReply(channel, code) {
  channel.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
}

function fail(channel, code) {
  try { writeReply(channel, code); } catch {}
  try { channel.destroy(); } catch { try { channel.end(); } catch {} }
}

function parseRequest(buffer) {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0x05) return { error: 0x01 };
  if (buffer[1] !== 0x01) return { error: 0x07 };
  let offset = 4;
  let host;
  if (buffer[3] === 0x01) {
    if (buffer.length < offset + 6) return null;
    host = [...buffer.subarray(offset, offset + 4)].join(".");
    offset += 4;
  } else if (buffer[3] === 0x03) {
    if (buffer.length < offset + 1) return null;
    const length = buffer[offset++];
    if (buffer.length < offset + length + 2) return null;
    host = buffer.subarray(offset, offset + length).toString("utf8");
    offset += length;
  } else if (buffer[3] === 0x04) {
    if (buffer.length < offset + 18) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(offset + i).toString(16));
    host = parts.join(":");
    offset += 16;
  } else return { error: 0x08 };
  return { host, port: buffer.readUInt16BE(offset), consumed: offset + 2 };
}

function ipv4Forbidden(bytes) {
  const [a, b] = bytes;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function ipv6Groups(host) {
  const value = String(host).toLowerCase();
  if (!value.includes(":")) return null;
  // RFC 4291 allows an IPv4 dotted-quad as the last 32 bits (::ffff:8.8.8.8).
  let dotted = null;
  let base = value;
  const lastColon = value.lastIndexOf(":");
  if (value.slice(lastColon + 1).includes(".")) {
    const parts = value.slice(lastColon + 1).split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    dotted = parts;
    base = value.slice(0, lastColon + 1);
  }
  const compressionAt = base.indexOf("::");
  let headGroups = [];
  let tailGroups = [];
  if (compressionAt === -1) {
    headGroups = base.split(":").filter(Boolean);
  } else {
    if (base.indexOf("::", compressionAt + 1) !== -1) return null;
    const head = base.slice(0, compressionAt);
    const tail = base.slice(compressionAt + 2);
    headGroups = head ? head.split(":").filter(Boolean) : [];
    tailGroups = tail ? tail.split(":").filter(Boolean) : [];
  }
  if (dotted) tailGroups.push(((dotted[0] << 8) | dotted[1]).toString(16), ((dotted[2] << 8) | dotted[3]).toString(16));
  if (compressionAt === -1) {
    const combined = dotted && tailGroups.length === 2 ? [...headGroups, ...tailGroups] : headGroups;
    return combined.length === 8 ? combined : null;
  }
  const fill = 8 - headGroups.length - tailGroups.length;
  if (fill < 0) return null;
  return [...headGroups, ...Array(fill).fill("0"), ...tailGroups];
}

function ipv6Forbidden(host) {
  const groups = ipv6Groups(host);
  if (!groups) return true;
  const numbers = groups.map((group) => /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN);
  if (numbers.some(Number.isNaN)) return true;
  const mappedBytes = () => [(numbers[6] >> 8) & 0xff, numbers[6] & 0xff, (numbers[7] >> 8) & 0xff, numbers[7] & 0xff];
  // ::ffff:0:0/96 IPv4-mapped and 64:ff9b::/96 NAT64 both embed an IPv4 target.
  if (numbers.slice(0, 5).every((n) => n === 0) && numbers[5] === 0xffff) return ipv4Forbidden(mappedBytes());
  if (numbers[0] === 0x64 && numbers[1] === 0xff9b && numbers.slice(2, 6).every((n) => n === 0)) return ipv4Forbidden(mappedBytes());
  if (numbers.every((n) => n === 0)) return true;
  if (numbers[0] === 0) return true;
  if (numbers.slice(0, 7).every((n) => n === 0) && numbers[7] === 1) return true;
  if ((numbers[0] & 0xfe00) === 0xfc00) return true;
  if ((numbers[0] & 0xffc0) === 0xfe80) return true;
  if ((numbers[0] & 0xff00) === 0xff00) return true;
  return false;
}

function isForbiddenIp(ip) {
  if (net.isIPv4(ip)) return ipv4Forbidden(ip.split(".").map(Number));
  return ipv6Forbidden(ip);
}

async function destinationAllowed(host) {
  if (net.isIP(host)) {
    const family = net.isIPv4(host) ? 4 : 6;
    return { allowed: !isForbiddenIp(host), address: host, family };
  }
  try {
    const entries = await dns.promises.lookup(host, { all: true });
    const usable = entries.find((entry) => !isForbiddenIp(entry.address));
    return usable ? { allowed: true, address: usable.address, family: usable.family } : { allowed: false };
  } catch {
    return { allowed: false };
  }
}

export function handleSocksConnection(channel, connect = net.connect) {
  let buffer = Buffer.alloc(0);
  let stage = "greeting";
  let upstream = null;
  let connected = false;
  const failConnection = (code) => {
    if (!connected) fail(channel, code);
    if (upstream) { try { upstream.destroy(); } catch {} }
  };
  const process = () => {
    if (stage === "greeting") {
      if (buffer.length < 2) return;
      if (buffer[0] !== 0x05) return failConnection(0x01);
      const methodsLength = buffer[1];
      if (buffer.length < 2 + methodsLength) return;
      if (![...buffer.subarray(2, 2 + methodsLength)].includes(0x00)) return failConnection(0xff);
      channel.write(Buffer.from([0x05, 0x00]));
      buffer = buffer.subarray(2 + methodsLength);
      stage = "request";
    }
    if (stage !== "request") return;
    const request = parseRequest(buffer);
    if (!request) { if (buffer.length > MAX_REQUEST_BYTES) failConnection(0x01); return; }
    if (request.error) return failConnection(request.error);
    buffer = buffer.subarray(request.consumed);
    stage = "resolving";
    destinationAllowed(request.host).then((decision) => {
      // The channel may have closed while DNS was pending; the stage guard here and the
      // close handler below together prevent orphan upstream connections.
      if (stage !== "resolving") return;
      if (!decision.allowed) return failConnection(0x02);
      stage = "connecting";
      upstream = connect({ host: decision.address, family: decision.family, port: request.port });
      upstream.once("connect", () => {
        connected = true;
        stage = "connected";
        writeReply(channel, 0x00);
        channel.pipe(upstream).pipe(channel);
        if (buffer.length) upstream.write(buffer);
        buffer = Buffer.alloc(0);
      });
      upstream.once("error", () => failConnection(0x05));
      upstream.once("close", () => { try { channel.end(); } catch {} });
    }).catch(() => failConnection(0x05));
  };
  channel.on("data", (chunk) => {
    if (stage === "connected") return;
    buffer = Buffer.concat([buffer, chunk]);
    if (stage === "resolving" || stage === "connecting") {
      if (buffer.length > MAX_PENDING_BYTES) failConnection(0x01);
      return;
    }
    process();
  });
  channel.once("error", () => { stage = "closed"; try { upstream?.destroy(); } catch {} });
  channel.once("close", () => { stage = "closed"; try { upstream?.destroy(); } catch {} });
  return channel;
}
