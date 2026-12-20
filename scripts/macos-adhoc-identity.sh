#!/usr/bin/env bash
# Sourced by scripts/macos-sign-linker.sh and scripts/macos-stable-codesign.sh.
# Stable ad-hoc identity for local macOS installs. TCC keys removable-volume
# and file grants on the designated requirement. The default ad-hoc
# requirement is `cdhash H"..."`, that binary's exact hash, so an Allow
# does not survive the next rebuild even when the identifier stays
# `dev.tracedecay.cli`. The linker default identifier is the hashed deps
# filename (`tracedecay-<hash>`). Release strip runs after the link and
# writes that filename back into the ad-hoc signature. This runs on the
# final file, after that strip, and embeds
# `designated => identifier "dev.tracedecay.cli"`. A Developer ID or other
# team signature is preserved.
TRACEDECAY_MACOS_CODE_SIGN_IDENTIFIER=dev.tracedecay.cli

# Re-sign `target` when it is an unsigned or ad-hoc Mach-O whose designated
# requirement is not the stable identifier. No-op off Darwin and for
# non-Mach-O files.
stabilize_macos_adhoc_identity() {
  local target=$1
  if [[ ${TRACEDECAY_ASSUME_DARWIN:-} != 1 && "$(uname -s)" != Darwin ]]; then
    return 0
  fi
  [[ -f $target ]] || {
    printf 'tracedecay installer: cannot sign missing binary %s\n' "$target" >&2
    return 1
  }
  local magic
  magic=$(od -An -t x1 -N 4 "$target" | tr -d ' \n')
  case $magic in
    feedfacf | cffaedfe | feedface | cefaedfe | cafebabe | bebafeca | cafebabf | bfbafeca) ;;
    *) return 0 ;;
  esac
  local report ident team designated
  # `-r-` prints `designated => ...`. `-dv` does not, so a cdhash requirement
  # is invisible there.
  report=$(codesign -d --verbose=2 -r- "$target" 2>&1 || true)
  if printf '%s\n' "$report" | grep -q '^Authority='; then
    return 0
  fi
  team=$(printf '%s\n' "$report" | sed -n 's/^TeamIdentifier=//p' | head -n 1)
  if [[ -n $team && $team != "not set" ]]; then
    return 0
  fi
  ident=$(printf '%s\n' "$report" | sed -n 's/^Identifier=//p' | head -n 1)
  designated=$(printf '%s\n' "$report" | sed -n 's/^designated => //p' | head -n 1)
  if [[ $ident == "$TRACEDECAY_MACOS_CODE_SIGN_IDENTIFIER" \
    && $designated == "identifier \"${TRACEDECAY_MACOS_CODE_SIGN_IDENTIFIER}\"" ]]; then
    return 0
  fi
  # `-r=designated => ...` is one argument. The `=` is both how the short
  # option takes its value and the marker that the value is requirement
  # text rather than a path.
  codesign --force --sign - \
    --identifier "$TRACEDECAY_MACOS_CODE_SIGN_IDENTIFIER" \
    -r="designated => identifier \"${TRACEDECAY_MACOS_CODE_SIGN_IDENTIFIER}\"" \
    "$target"
}
