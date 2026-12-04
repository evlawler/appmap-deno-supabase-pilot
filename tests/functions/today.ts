// A made-up function whose path depends on the date: it answers "open" only
// in the year the fixture was written for. Without a fixed clock, a test of
// it passes that year and fails the next.
Deno.serve(() => {
  const year = new Date().getUTCFullYear();
  return Response.json({
    state: year === 2031 ? 'open' : 'closed',
    year,
    nowIso: new Date(Date.now()).toISOString(),
    asText: Date().length > 0,
    isDate: new Date() instanceof Date,
    parsed: new Date('2000-01-02T00:00:00Z').getTime(),
  });
});
