/** `process.env.NODE_ENV` as the bundled app sees it. */
export const GET = () => new Response(process.env.NODE_ENV);
