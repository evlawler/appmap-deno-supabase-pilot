// A made-up function with the two outcomes a status code hides. It reads a
// job row. With no row it still answers 200, with `success: false`, and
// writes nothing. With a row it marks the job done.
const backend = Deno.env.get('SUPABASE_URL')!;

Deno.serve(async () => {
  const read = await fetch(`${backend}/rest/v1/jobs?select=id&state=eq.waiting`);
  const jobs = (await read.json()) as Array<{ id: number }>;
  if (jobs.length === 0) {
    return Response.json({ success: false, code: 'nothing_to_do', detail: 'PRIVATE-DETAIL-TEXT that is not a code' });
  }
  await fetch(`${backend}/rest/v1/jobs?id=eq.${jobs[0].id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'done' }),
  });
  return Response.json({ success: true, code: 'done' });
});
