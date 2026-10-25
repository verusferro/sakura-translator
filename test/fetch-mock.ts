/** A test double for `fetch`: bun's `typeof fetch` also has `preconnect`, which no mock needs, so a plain function takes this one cast. */
export const asFetch = (mock: unknown) => mock as typeof fetch;
