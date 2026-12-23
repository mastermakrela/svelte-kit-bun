/** Reads the whole body, so tests can assert on what arrives and on `BODY_SIZE_LIMIT`. */
export const POST = async ({ request }) => new Response(await request.text());
