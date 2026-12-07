/** did:key ↔ ed25519 public key binding for the coronation rite.
 *
 *  Re-exports the shared implementation from `services/identity/did-key.ts`
 *  so crown and core identity never drift on Ed25519 multicodec derivation. */

export {
  didKeyFromPublicKey,
  didKeyMatchesPublicKey,
  didKeyMultibaseFromPublicKey,
} from "../identity/did-key";
