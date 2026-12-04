// A made-up function that calls a slow outside host several times, then
// saves a result. With BUDGET_MS set it watches the clock: once the budget
// is spent it hands the rest off (one row in `handoffs`) and answers 202.
// Without a budget it just keeps going, which is how a function ends up
// stopped by the platform with its work half done.
const backend = Deno.env.get('SUPABASE_URL')!;
const budget = Number(Deno.env.get('BUDGET_MS')) || 0;

const post = (table: string, row: unknown) =>
  fetch(`${backend}/rest/v1/${table}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(row),
  });

Deno.serve(async (req) => {
  const { steps } = await req.json();
  const started = Date.now();
  for (let step = 0; step < steps; step++) {
    if (budget && Date.now() - started >= budget) {
      await post('handoffs', { next_step: step, state: 'queued' });
      return Response.json({ success: true, code: 'handed_off' }, { status: 202 });
    }
    await (await fetch(`https://slow.example/step/${step}`)).text();
  }
  await post('results', { state: 'done' });
  return Response.json({ success: true, code: 'done' });
});
