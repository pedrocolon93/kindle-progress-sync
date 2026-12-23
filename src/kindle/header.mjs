/**
 * Parses PalmDB + MOBI/KF8 headers from the first 16 KB of a Kindle book.
 * Extracts uncompressed textLength, ISBN-13 (EXTH 104), title (EXTH 503), and author (EXTH 100).
 */

export function parseMobiHeader(buf) {
  if (!buf || buf.length < 86) return null;

  const type = buf.subarray(60, 64).toString('ascii');
  const creator = buf.subarray(64, 68).toString('ascii');
  if (type !== 'BOOK' || creator !== 'MOBI') {
    return null;
  }

  const pdbName = buf.subarray(0, 32).toString('ascii').replace(/\0/g, '').trim();
  const numRecords = buf.readUInt16BE(76);
  const rec0Offset = buf.readUInt32BE(78);
  if (rec0Offset + 36 > buf.length) return null;

  const textLength = buf.readUInt32BE(rec0Offset + 4);
  const uniqueId = buf.readUInt32BE(rec0Offset + 32);
  const azw3Guid = pdbName ? `${pdbName}:${uniqueId.toString(16).toUpperCase().padStart(8, '0')}` : null;
  const mobiMagic = buf.subarray(rec0Offset + 16, rec0Offset + 20).toString('ascii');
  if (mobiMagic !== 'MOBI') {
    return { textLength, azw3Guid, isbn: null, title: null, author: null, formatVersion: null };
  }

  const mobiHeaderLen = buf.readUInt32BE(rec0Offset + 20);
  const formatVersion = buf.readUInt32BE(rec0Offset + 36);
  const exthFlags = rec0Offset + 132 <= buf.length ? buf.readUInt32BE(rec0Offset + 128) : 0;

  let isbn = null;
  let exthTitle = null;
  let exthAuthor = null;

  if (exthFlags & 0x40) {
    let off = rec0Offset + 16 + mobiHeaderLen;
    if (off + 12 <= buf.length && buf.subarray(off, off + 4).toString('ascii') === 'EXTH') {
      const exthCount = buf.readUInt32BE(off + 8);
      off += 12;
      for (let i = 0; i < exthCount && off + 8 <= buf.length; i++) {
        const id = buf.readUInt32BE(off);
        const len = buf.readUInt32BE(off + 4);
        if (len < 8 || off + len > buf.length) break;
        const val = buf.subarray(off + 8, off + len);
        off += len;

        if (id === 104) {
          const cleaned = val.toString('utf8').replace(/[^0-9Xx]/g, '');
          if (cleaned.length === 10 || cleaned.length === 13) isbn = cleaned;
        } else if (id === 503 && !exthTitle) {
          exthTitle = val.toString('utf8').trim();
        } else if (id === 100 && !exthAuthor) {
          exthAuthor = val.toString('utf8').trim();
        }
      }
    }
  }

  const ignoredAuthor = (process.env.IGNORE_AUTHOR || '').trim().toLowerCase();
  const rawAuthor = exthAuthor && exthAuthor.toLowerCase() !== ignoredAuthor ? exthAuthor : '';
  const guessed = exthTitle ? guessTitleAndAuthor(exthTitle, rawAuthor) : null;

  return {
    numRecords,
    formatVersion,
    textLength,
    azw3Guid,
    isbn,
    title: guessed?.title || null,
    author: guessed?.author || rawAuthor || null,
  };
}

// ---------------------------------------------------------------------------
// KFX (CONT / Binary Ion) position_id_map (type 265) maxPid parser
// ---------------------------------------------------------------------------

function readIonVarUInt(buf, pos) {
  let val = 0;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i++];
    val = (val << 7) | (b & 0x7f);
    if (b & 0x80) break;
  }
  return { val, next: i };
}

function readIonPositiveInt(buf, pos, len) {
  let val = 0;
  for (let i = 0; i < len; i++) {
    val = val * 256 + buf[pos + i];
  }
  return val;
}

/**
 * Parses the KFX CONT container header to locate the `position_id_map` (type 265) entity.
 * Returns { headerLen, needsMoreBytes, posMapOffset, posMapLength } or null.
 */
export function parseKfxContHeader(buf) {
  if (!buf || buf.length < 18) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'CONT') return null;

  const headerLen = buf.readUInt32LE(6);
  const infoOff = buf.readUInt32LE(10);
  const infoLen = buf.readUInt32LE(14);

  if (headerLen > buf.length) {
    return { headerLen, needsMoreBytes: true, posMapOffset: 0, posMapLength: 0 };
  }

  // Decode Binary Ion container info struct for field 413 (bcIndexTabOffset) & 414 (bcIndexTabLength)
  let idxOff = 18;
  let idxLen = 0;
  if (infoOff + infoLen <= buf.length && infoLen > 4) {
    const info = buf.subarray(infoOff, infoOff + infoLen);
    // Skip optional 4-byte Ion BVM (e0 01 00 ea) + struct header
    let p = 0;
    if (info[0] === 0xe0 && info[1] === 0x01 && info[2] === 0x00 && info[3] === 0xea) p = 4;
    if (p < info.length && (info[p] >> 4) === 0xd) {
      const low = info[p++] & 0x0f;
      if (low === 0x0e) {
        p = readIonVarUInt(info, p).next;
      }
      while (p < info.length) {
        const field = readIonVarUInt(info, p);
        p = field.next;
        if (p >= info.length) break;
        const td = info[p++];
        const type = td >> 4;
        let len = td & 0x0f;
        if (len === 0x0e) {
          const l = readIonVarUInt(info, p);
          len = l.val;
          p = l.next;
        } else if (len === 0x0f) {
          len = 0; // null
        }
        if (type === 2 && len > 0 && p + len <= info.length) {
          const num = readIonPositiveInt(info, p, len);
          if (field.val === 413) idxOff = num;
          else if (field.val === 414) idxLen = num;
        }
        p += len;
      }
    }
  }

  const end = Math.min(idxOff + idxLen, buf.length);
  for (let p = idxOff; p + 24 <= end; p += 24) {
    const type = buf.readUInt32LE(p + 4);
    if (type === 265) {
      const relOffset = Number(buf.readBigUInt64LE(p + 8));
      const length = Number(buf.readBigUInt64LE(p + 16));
      return {
        headerLen,
        needsMoreBytes: false,
        posMapOffset: headerLen + relOffset,
        posMapLength: length,
      };
    }
  }

  return { headerLen, needsMoreBytes: false, posMapOffset: 0, posMapLength: 0 };
}

/**
 * Extracts maxPid from the last ~64 bytes of a KFX `position_id_map` (type 265) entity.
 * Scans for Binary Ion field 184 (VarUInt 0x01 0xb8) followed by a positive int (type 2).
 */
export function parseKfxMaxPidFromTail(tail) {
  if (!tail || tail.length < 4) return 0;
  let lastPid = 0;
  for (let i = 0; i + 3 < tail.length; i++) {
    if (tail[i] === 0x01 && tail[i + 1] === 0xb8 && (tail[i + 2] >> 4) === 2) {
      const len = tail[i + 2] & 0x0f;
      if (len >= 1 && len <= 4 && i + 3 + len <= tail.length) {
        lastPid = readIonPositiveInt(tail, i + 3, len);
      }
    }
  }
  return lastPid;
}

/**
 * Cleans up messy Send-to-Kindle filenames like:
 * - "_OceanofPDF.com_Sometimes_I_scare_myself_-_Jeneva_Rose"
 * - "Maas_Sarah_J_-_Crescent_City_1_-_House_of_Earth_and_Blood"
 */
export function cleanBookTitle(raw) {
  if (!raw) return '';
  return raw
    .replace(/^_?OceanofPDF\.com_?/i, '')
    .replace(/\.(epub|mobi|azw3|kfx|pdf)$/i, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function guessTitleAndAuthor(rawTitle, rawAuthor = '') {
  const cleaned = cleanBookTitle(rawTitle);
  const parts = cleaned.split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  let title = cleaned;
  const ignoredAuthor = (process.env.IGNORE_AUTHOR || '').trim().toLowerCase();
  let author = rawAuthor && rawAuthor.toLowerCase() !== ignoredAuthor ? rawAuthor : '';

  if (parts.length >= 2) {
    // Handle "Last, First - Series - Title" or "Title - Author"
    if (parts.length === 2) {
      title = parts[0];
      if (!author) author = parts[1];
    } else {
      title = parts[parts.length - 1];
      if (!author) author = parts[0];
    }
  }

  return { title, author };
}

/**
 * Computes reading percentage (0-100) from Kindle sidecar location and book length.
 * Prefers KFX maxPid (exact match with Kindle devices/apps), falling back to AZW3 textLength.
 */
export function computeProgressPercent(location, { maxPid = 0, textLength = 0, contentSize = 0 } = {}) {
  const pos = Number(location || 0);
  if (pos <= 0) return 0;
  const denom = maxPid > 0 ? maxPid : textLength > 0 ? textLength : contentSize;
  if (!denom || denom <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((pos / denom) * 100)));
}
