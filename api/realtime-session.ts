const VOICES: Record<string, string> = {
  prof_compiler: 'cedar', mensa_sepp: 'ash', sysadmin_heli: 'echo', pond_dj: 'verse',
};
export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method Not Allowed' }); return; }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) { res.status(503).json({ error: 'OPENAI_API_KEY not configured' }); return; }
  const voice = VOICES[String(req.headers?.['x-campus-npc'] ?? 'prof_compiler')] ?? VOICES.prof_compiler;
  let sdp = '';
  try { sdp = typeof req.text === 'function' ? await req.text() : typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? ''); }
  catch { res.status(400).json({ error: 'Invalid SDP body' }); return; }
  if (!sdp || Buffer.byteLength(sdp, 'utf8') >= 65536) { res.status(413).json({ error: 'SDP body too large' }); return; }
  const form = new FormData();
  form.append('sdp', sdp);
  form.append('session', JSON.stringify({ type: 'realtime', model: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2.1', audio: { output: { voice } } }));
  const upstream = await fetch('https://api.openai.com/v1/realtime/calls', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form });
  const body = await upstream.text();
  res.status(upstream.status); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', upstream.ok ? 'application/sdp' : 'application/json'); res.send(body);
}
