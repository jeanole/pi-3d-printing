// Zip archives, as much as 3MF files need: read every entry of one (zip64 too: lib3mf, OpenSCAD's 3MF writer, writes
// it), write one from named entries (deflated, plain zip: projects here stay far below 4 GB).

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const MAX32 = 0xffffffff;

/** The entries of zip `data`, by name, in the archive's order. */
export function readZip(data: Buffer): Map<string, Buffer> {
	let end = -1;
	for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
		if (data.readUInt32LE(i) === 0x06054b50) {
			end = i;
			break;
		}
	}
	if (end < 0) throw new Error("not a zip file");
	let count = data.readUInt16LE(end + 10);
	let at = data.readUInt32LE(end + 16);
	// Zip64: the end record's locator, just before it, points at the zip64 end record with the real values.
	if (end >= 20 && data.readUInt32LE(end - 20) === 0x07064b50) {
		const end64 = Number(data.readBigUInt64LE(end - 12));
		if (data.readUInt32LE(end64) === 0x06064b50) {
			count = Number(data.readBigUInt64LE(end64 + 32));
			at = Number(data.readBigUInt64LE(end64 + 48));
		}
	}
	const entries = new Map<string, Buffer>();
	for (let n = 0; n < count; n++) {
		if (data.readUInt32LE(at) !== 0x02014b50) throw new Error("broken zip directory");
		const method = data.readUInt16LE(at + 10);
		let size = data.readUInt32LE(at + 20);
		let usize = data.readUInt32LE(at + 24);
		const nameLength = data.readUInt16LE(at + 28);
		const extraLength = data.readUInt16LE(at + 30);
		const commentLength = data.readUInt16LE(at + 32);
		let local = data.readUInt32LE(at + 42);
		const name = data.toString("utf8", at + 46, at + 46 + nameLength);
		// Zip64: the values that do not fit, in the extra field 1, in this order.
		for (let e = at + 46 + nameLength; e + 4 <= at + 46 + nameLength + extraLength; ) {
			const id = data.readUInt16LE(e);
			const length = data.readUInt16LE(e + 2);
			if (id === 1) {
				let f = e + 4;
				if (usize === MAX32) {
					usize = Number(data.readBigUInt64LE(f));
					f += 8;
				}
				if (size === MAX32) {
					size = Number(data.readBigUInt64LE(f));
					f += 8;
				}
				if (local === MAX32) local = Number(data.readBigUInt64LE(f));
			}
			e += 4 + length;
		}
		at += 46 + nameLength + extraLength + commentLength;
		if (name.endsWith("/")) continue;
		const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
		const raw = data.subarray(start, start + size);
		if (method === 0) entries.set(name, Buffer.from(raw));
		else if (method === 8) entries.set(name, inflateRawSync(raw));
		else throw new Error(`zip entry ${name}: unsupported compression ${method}`);
	}
	return entries;
}

/** A zip of `entries` (name and contents, in that order), each deflated. */
export function writeZip(entries: Iterable<readonly [string, string | Buffer]>): Buffer {
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	let count = 0;
	for (const [name, contents] of entries) {
		const data = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
		const packed = deflateRawSync(data);
		const nameBytes = Buffer.from(name, "utf8");
		const crc = crc32(data);
		const head = Buffer.alloc(30);
		head.writeUInt32LE(0x04034b50, 0);
		head.writeUInt16LE(20, 4);
		head.writeUInt16LE(0x0800, 6); // names are UTF-8
		head.writeUInt16LE(8, 8);
		head.writeUInt16LE(0, 10);
		head.writeUInt16LE(0x21, 12); // 1980-01-01
		head.writeUInt32LE(crc, 14);
		head.writeUInt32LE(packed.length, 18);
		head.writeUInt32LE(data.length, 22);
		head.writeUInt16LE(nameBytes.length, 26);
		head.writeUInt16LE(0, 28);
		const dir = Buffer.alloc(46);
		dir.writeUInt32LE(0x02014b50, 0);
		dir.writeUInt16LE(20, 4);
		dir.writeUInt16LE(20, 6);
		head.copy(dir, 8, 6, 30);
		dir.writeUInt32LE(offset, 42);
		locals.push(head, nameBytes, packed);
		central.push(dir, nameBytes);
		offset += head.length + nameBytes.length + packed.length;
		count++;
	}
	const size = central.reduce((n, b) => n + b.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(count, 8);
	end.writeUInt16LE(count, 10);
	end.writeUInt32LE(size, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, ...central, end]);
}
