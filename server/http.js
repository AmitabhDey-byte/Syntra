export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function getCookie(request, name) {
  return (request.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function makeCookie(name, value, maxAge, secure, sameSite = 'Strict') {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export async function readJson(request, expectedOrigin) {
  const origin = request.headers.origin;
  if ((origin && origin !== expectedOrigin) || (request.headers['sec-fetch-site'] &&
    (request.headers['sec-fetch-site'] !== 'same-origin' || origin !== expectedOrigin))) {
    throw new HttpError(403, 'This request must come from the Relay Market site.');
  }
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError(415, 'Send JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) { request.resume(); throw new HttpError(413, 'Request is too large.'); }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid object');
    return body;
  } catch { throw new HttpError(400, 'Invalid JSON request.'); }
}
