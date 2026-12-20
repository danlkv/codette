// SPDX-License-Identifier: Apache-2.0

// Claude saves a conversation as a tree: each record names its parent
// (`parentUuid`; a compaction record names it in `logicalParentUuid`). Going
// back to an earlier message and continuing appends a second branch to the
// same file. The conversation is the branch that ends at the last record.
//
// Returns the lines on that branch, in file order. Lines without a `uuid`
// (titles, settings) are kept. Parents outside `lines` end the walk, so a
// page from the middle of a file keeps its own records.
export function activeBranch(lines) {
  const records = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  const byId = new Map();
  for (const r of records) if (r?.uuid) byId.set(r.uuid, r);
  const last = records.findLast((r) => r?.uuid && !r.isSidechain);
  if (!last) return lines;
  const keep = new Set();
  for (let r = last; r && !keep.has(r.uuid); r = byId.get(r.parentUuid ?? r.logicalParentUuid)) keep.add(r.uuid);
  return lines.filter((_, i) => !records[i]?.uuid || keep.has(records[i].uuid));
}
