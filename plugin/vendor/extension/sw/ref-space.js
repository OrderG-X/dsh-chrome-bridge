// Keep these refs disjoint from both the main document and iframe slots.
export const AX_REF_BASE = 2 ** 52
export const isAxRef = (ref) => Number.isSafeInteger(Number(ref)) && Number(ref) >= AX_REF_BASE
