// A made-up function that answers 202 at once and does its work afterwards,
// through EdgeRuntime.waitUntil. With CRASH=1 the background work throws
// after the reply has gone, so the caller never hears of it.
const backend = Deno.env.get('SUPABASE_URL')!;

async function work(): Promise<void> {
  await fetch(`${backend}/rest/v1/jobs?select=id`);
  if (Deno.env.get('CRASH') === '1') {
    // deno-lint-ignore no-explicit-any
    (globalThis as any).someNameThatDoesNotExist.run();
  }
  await fetch(`${backend}/rest/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'done' }),
  });
}

Deno.serve(() => {
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime.waitUntil(work());
  return Response.json({ accepted: true }, { status: 202 });
});
