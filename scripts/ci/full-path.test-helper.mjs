// Expose the unchanged fallback path to legacy CI contract assertions. Strip
// only the exact reviewed reuse guard. Mutated guards remain visible.
export function fullPath(workflow) {
  const guard = "!(needs.reuse-pr.result == 'success' && needs.reuse-pr.outputs.reuse == 'true')";
  return workflow
    .replace(/^  reuse-pr:\n[\s\S]*?(?=^  [\w-]+:\n)/m, '')
    .replace(/^    needs: reuse-pr\n/gm, '')
    .replace(/^(    needs: )\[reuse-pr, ([\w-]+)\]$/gm, '$1$2')
    .replace(/^    needs: \[reuse-pr, /gm, '    needs: [')
    .replaceAll("    if: ${{ !cancelled() && " + guard + " }}\n", '')
    .replaceAll('    if: ${{ !cancelled() && ' + guard + ' && (always()) }}', '    if: ${{ always() }}')
    .replaceAll('    if: ${{ !cancelled() && ' + guard + " && (needs.changes.outputs.pg15 == 'true') }}",
      "    if: ${{ needs.changes.outputs.pg15 == 'true' }}")
    .replaceAll('    if: ${{ !cancelled() && ' + guard + " && (needs.changes.outputs.forward == 'true') }}",
      "    if: ${{ needs.changes.outputs.forward == 'true' }}")
    .replace(/^          PROVEN_REUSE: .*\n/m, '')
    .replace(/^          if \[\[ "\$\{PROVEN_REUSE:-false\}" == true \]\]; then\n[^\n]+\n            exit 0\n          fi\n/m, '');
}
