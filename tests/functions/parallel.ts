// A made-up function that runs three lookups at once. Their calls overlap,
// which is what a single-thread recording cannot describe.
const backend = Deno.env.get('SUPABASE_URL')!;

Deno.serve(async () => {
  const tables = ['a', 'b', 'c'];
  await Promise.all(tables.map(async (t) => {
    await (await fetch(`${backend}/rest/v1/${t}?select=id`)).text();
    await (await fetch(`${backend}/rest/v1/${t}_detail?select=id`)).text();
  }));
  return Response.json({ success: true });
});
