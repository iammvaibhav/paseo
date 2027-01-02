import { exportPublicKey, generateKeyPair, openSealed } from "@getpaseo/relay/e2ee";
import type { DaemonClientCore } from "./daemon-client-core.js";

/**
 * One value of a secret card. The daemon seals it to a key made here for this call, so a host
 * that relays the connection, a frame log or a message observer sees ciphertext only.
 */
export async function revealSecret(
  client: Pick<DaemonClientCore, "secretCardRequest">,
  input: { ref: string; fieldIndex: number },
): Promise<string> {
  const keyPair = generateKeyPair();
  try {
    const response = await client.secretCardRequest(
      "secret_card.reveal.request",
      { ...input, publicKey: exportPublicKey(keyPair.publicKey) },
      { timeout: 15_000 },
    );
    if (response.sealed === null) {
      throw new Error(response.error ?? "The host did not return the secret");
    }
    return openSealed(keyPair, response.sealed);
  } finally {
    keyPair.secretKey.fill(0);
  }
}
