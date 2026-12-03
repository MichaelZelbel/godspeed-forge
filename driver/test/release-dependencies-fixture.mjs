// Eligibility fixture for workable.ts at Archon ddc9835236f9aa1b04daa45ac3ea812d63484723.
// .archon/workflows/sdlc/.shared/workable.ts, dependencies and its open-board check.
export function pickerDependencies(body) {
  return body.split(/\r?\n/).flatMap(line => {
    const declaration = /^\s*[-*]?\s*\**depends on\**:?\**\s*(.*)$/i.exec(line);
    return declaration ? Array.from(declaration[1].matchAll(/#(\d+)/g), ref => Number(ref[1])) : [];
  });
}

export const canBuild = (ticket, open) => !pickerDependencies(ticket).some(n => open.has(n));
