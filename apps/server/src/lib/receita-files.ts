import { createReadStream } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInflateRaw } from "node:zlib";

/**
 * Reads the Receita Federal zips as streams: the whole set is about 8 GB
 * zipped, so nothing is unpacked to disk. Node only.
 */

/** Every field is quoted, so `";"` only occurs between fields. */
export function splitRow(line: string): string[] {
  const inner = line.replace(/\r$/, "");
  if (!inner.startsWith('"') || !inner.endsWith('"')) return [];
  return inner
    .slice(1, -1)
    .split('";"')
    .map((f) => f.replaceAll('""', '"'));
}

export async function findZips(folder: string, prefix: "Empresas" | "Estabelecimentos" | "Municipios") {
  const names = await readdir(folder);
  return names
    .filter((n) => n.toLowerCase().startsWith(prefix.toLowerCase()) && n.toLowerCase().endsWith(".zip"))
    .sort()
    .map((n) => join(folder, n));
}

/** Where the compressed bytes of the zip's first (and only) file begin. */
async function dataOffset(path: string): Promise<number> {
  const file = await open(path);
  try {
    const header = Buffer.alloc(30);
    const { bytesRead } = await file.read(header, 0, 30, 0);
    if (bytesRead < 30 || header.readUInt32LE(0) !== 0x04034b50) throw new Error(`${path} is not a zip file`);
    if (header.readUInt16LE(8) !== 8) throw new Error(`${path} uses a compression this script can't read`);
    return 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  } finally {
    await file.close();
  }
}

/** Lines of the CSV inside the zip, in batches, which is several times faster than one by one. */
export async function* readLines(path: string): AsyncGenerator<string[]> {
  const input = createReadStream(path, { start: await dataOffset(path), highWaterMark: 1 << 20 });
  const inflate = createInflateRaw({ chunkSize: 1 << 20 });
  input.on("error", (err) => inflate.destroy(err));
  input.pipe(inflate);
  let rest = "";
  for await (const chunk of inflate as AsyncIterable<Buffer>) {
    // Single-byte encoding: a chunk can't cut a character in half.
    const lines = (rest + chunk.toString("latin1")).split("\n");
    rest = lines.pop() ?? "";
    if (lines.length) yield lines;
  }
  if (rest) yield [rest];
}
