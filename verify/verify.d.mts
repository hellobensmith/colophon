export interface ProofBundleLike {
  scheme: string;
  text_root: string;
  chapter_count: number;
  translation?: { id: string };
  chapters: readonly { key: string; leaf_count: number; position: number; path: readonly string[] }[];
  proofs: readonly {
    kind: string;
    id: string;
    text: string;
    note: string | null;
    chapter: string;
    leaf_index: number;
    path: readonly string[];
  }[];
}

export interface SignedEnvelope {
  payload: string;
  signature: string;
  publicKey: string;
  keyId: string;
}

export function leafHash(leaf: { kind: string; id: string; text: string; note: string | null }): Promise<Uint8Array>;
export function chapterHash(key: string, chapterRoot: Uint8Array): Promise<Uint8Array>;
export function climb(
  leaf: Uint8Array,
  index: number,
  size: number,
  path: readonly Uint8Array[],
): Promise<Uint8Array | null>;
export function verifyBundle(
  bundle: ProofBundleLike,
  root: string,
): Promise<{ ok: boolean; failures: string[] }>;
export function verifySigned(
  envelope: SignedEnvelope,
  pin?: string,
): Promise<
  | { ok: true; statement: Record<string, unknown> & { textRoot: string; translation: string }; keyId: string; pinned: boolean | null }
  | { ok: false; reason: string }
>;
export function verifyHost(
  base: string,
  reference: string,
  options?: { translation?: string; pin?: string; root?: string },
): Promise<{
  root: string | null;
  rootSource: string | null;
  signature: { present: boolean; keyId?: string; pinned?: boolean | null; issuer?: string; issuedAt?: string } | null;
  proofs: { checked: number; failures: string[] } | null;
  shown: number | null;
  ok: boolean;
  problems: string[];
}>;
