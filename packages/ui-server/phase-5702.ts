import { readFileSync } from "node:fs";
import { Inflate, inflateSync } from "fflate";
import { SaxesParser } from "saxes";
import { readZipDirectory } from "./src/attachments/zip-directory";
const bytes = new Uint8Array(readFileSync("/tmp/ok-5702.docx"));
const d = readZipDirectory(bytes);
if (!d.ok) throw 0;
const e = d.entries.find((x) => x.name === "word/document.xml")!;
const view = new DataView(bytes.buffer);
const start =
  e.localOffset +
  30 +
  view.getUint16(e.localOffset + 26, true) +
  view.getUint16(e.localOffset + 28, true);
const data = bytes.subarray(start, start + e.compressedSize);
const time = (label: string, f: () => void) => {
  const t = performance.now();
  f();
  console.log(label, Math.round(performance.now() - t), "ms");
};
for (const push of [512, 4096, 65536])
  time(`inflate push=${push}`, () => {
    let n = 0;
    const inf = new Inflate((c) => {
      n += c.length;
    });
    for (let at = 0; at < data.length; at += push)
      inf.push(data.subarray(at, at + push), at + push >= data.length);
  });
time("inflateSync", () => inflateSync(data));
const xml = inflateSync(data);
time("decode", () => new TextDecoder().decode(xml));
const text = new TextDecoder().decode(xml);
time("saxes whole", () => {
  const p = new SaxesParser({ xmlns: true, position: false });
  let s = "";
  p.on("text", (t) => {
    s += t;
  });
  p.write(text).close();
});
time("saxes 64K chunks", () => {
  const p = new SaxesParser({ xmlns: true, position: false });
  let s = "";
  p.on("text", (t) => {
    s += t;
  });
  for (let i = 0; i < text.length; i += 65536) p.write(text.slice(i, i + 65536));
  p.close();
});
