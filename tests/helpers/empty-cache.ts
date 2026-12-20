export function emptyCache() {
  return { residentBytes: () => ({ packing: 0, vectors: 0, candidates: 0 }), releaseResident() {} };
}
