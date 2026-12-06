// An RS256 JWT checked against a public key, as Google's token endpoint checks a service account's assertion.

import { fromBase64url, fromBase64urlText } from "@dustinedwards/site-runtime/encoding";

export type JWK = JsonWebKey;

/** The claims of an RS256 JWT signed by the key, from the issuer, for the audience; throws otherwise. */
export async function verifyRs256(
  token: string,
  jwk: JWK,
  expect: { issuer: string; audience: string },
): Promise<Record<string, unknown>> {
  const [head, body, sig] = token.split(".");
  if (!head || !body || !sig) throw new Error("not a JWT");
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64url(sig),
    new TextEncoder().encode(`${head}.${body}`),
  );
  const claims = JSON.parse(fromBase64urlText(body)) as Record<string, unknown>;
  if (!ok || claims.iss !== expect.issuer || claims.aud !== expect.audience)
    throw new Error("bad JWT");
  return claims;
}
