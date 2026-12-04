// A made-up function for the tests. It reads "notes" rows for a subject from
// the backend, sends them to a made-up model host as a labelled block, and
// saves the draft. Nothing here is a real service.
const backend = Deno.env.get('SUPABASE_URL')!;

Deno.serve(async (req) => {
  const { subject } = await req.json();
  const read = await fetch(`${backend}/rest/v1/notes?select=id,text&subject=eq.${subject}`, {
    headers: { accept: 'application/json' },
  });
  const notes = (await read.json()) as Array<{ id: number; text: string }>;

  const material = notes.map((n) => `- ${n.text}`).join('\n');
  const model = await fetch('https://model.example/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${Deno.env.get('MODEL_KEY')}` },
    body: JSON.stringify({
      model: 'example-model-1',
      messages: [
        { role: 'system', content: 'Write one short draft from the material.' },
        { role: 'user', content: `<subject>${subject}</subject>\n<material>\n${material}\n</material>` },
      ],
    }),
  });
  const draft = (await model.json()).choices[0].message.content as string;

  await fetch(`${backend}/rest/v1/drafts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', prefer: 'return=minimal' },
    body: JSON.stringify({ subject, draft }),
  });
  return Response.json({ success: true });
});
