/** 只认栅格签名，不依据扩展名把任意内容变成可执行图片响应。 */
export function imageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString())) return 'image/gif';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return undefined;
}

/** 仅识别常见视频容器签名，不把改名的 HTML 或 AVIF 图片作为视频发送。 */
export function videoMime(data: Buffer): string | undefined {
  if (data.subarray(4, 8).toString() === 'ftyp') {
    const brand = data.subarray(8, 12).toString();
    if (brand === 'qt  ') return 'video/quicktime';
    if (/^(isom|iso[2-9]|mp4[12v]|avc1|M4V |dash|MSNV|3gp[4-9])$/.test(brand)) return 'video/mp4';
  }
  if (data.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && data.includes(Buffer.from('webm'))) return 'video/webm';
  if (data.subarray(0, 4).toString() === 'OggS' && data.includes(Buffer.from('theora'))) return 'video/ogg';
  return undefined;
}

