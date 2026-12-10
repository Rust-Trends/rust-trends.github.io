+++
title = "Is your Rust project post-quantum ready? A copy-paste prompt"
path = "pqc-audit-prompt"
date = 2026-12-10
description = "A copy-paste prompt for your coding agent that audits a Rust project for post-quantum key exchange: rustls, ring, OpenSSL, native-tls and cargo."
[extra]
seo_title = "Post-Quantum Readiness Audit for Rust Projects: A Copy-Paste Prompt"
toc_not_generate = true
+++

## Summary

On 2026-12-02 the NSA advised an immediate move to post-quantum cryptography (PQC). The Rust
Foundation followed on 2026-12-04 with
[Rust, Post-Quantum Cryptography, and You](https://rustfoundation.org/media/rust-post-quantum-cryptography-and-you/).
The short version: most Rust projects already get post-quantum key exchange through rustls,
openssl or native-tls. The gaps sit in a few predictable places:

- rustls older than 0.23.48 built with `default-features = false`, which drops `prefer-post-quantum`
- anything that still uses `ring`, which has no PQ support (quinn, rcgen and older ureq default to it)
- OpenSSL older than 3.5, or `native-tls` on macOS
- the toolchain itself: cargo on macOS and Windows does not use PQC by default yet

The prompt below turns that into a checklist for your coding agent (Claude Code, Codex, Cursor or
similar). It runs read-only first, reports every finding with evidence, proposes the fix, and
only changes code after you approve.

Version numbers are from the Rust Foundation post as of 2026-12-08. Check for newer releases.

## The prompt

<p><button type="button" id="copy-prompt">Copy prompt</button></p>

````text
You are auditing this Rust project for post-quantum cryptography (PQC) readiness.
Goal: find out whether this project uses post-quantum key exchange, and if not,
show exactly how to enable it.

Reference: Rust Foundation, "Rust, Post-Quantum Cryptography, and You" (2026-12-04,
updated 2026-12-08): https://rustfoundation.org/media/rust-post-quantum-cryptography-and-you/
Read it first if you can fetch it. Version facts below come from that post; check
crates.io and RustSec for anything newer before recommending a version.

## Rules
1. Phase 1 and 2 are read-only. Do not edit files, run `cargo update`, or commit
   until I approve the plan in phase 3.
2. Every finding needs evidence: the Cargo.lock entry, the `cargo tree` path, or
   the file and line. No evidence, no finding.
3. Label every claim: PROVEN (you saw it), CANDIDATE (likely, list the
   alternatives), UNKNOWN (could not determine), NOT EXAMINED. Do not guess.
4. A hit from a check is a starting point, not automatically an action item.
5. Cover every workspace member and every target platform we build for.

## Phase 1: inventory
- Which TLS stacks are in the lock file: rustls, openssl / openssl-sys,
  native-tls. Which crates pull each one in.
- For rustls: version, crypto provider (aws-lc-rs, ring, rustls-graviola), and
  whether `prefer-post-quantum` is enabled.
- Target platforms (Linux, macOS, Windows) and how OpenSSL is linked (system or
  static).

Commands (adapt to the workspace):
  cargo tree -e features -i rustls
  cargo tree -i ring
  cargo tree -i openssl-sys
  cargo tree -i native-tls
  strings target/release/<binary> | grep -E '^OpenSSL [0-9]'   # static OpenSSL version

## Phase 2: checks
Report each item as PASS, GAP, or N/A, with evidence.

TLS libraries
- [ ] rustls >= 0.23.48. From 0.23.48 rustls always prefers PQ key exchange
      and deprecates the ring provider. Since 0.23.27 PQ is the default through
      the default feature `prefer-post-quantum`. Flag every crate that uses
      rustls with `default-features = false` without that feature.
- [ ] rustls crypto provider is aws-lc-rs (the default) or rustls-graviola
      (third party, not maintained by the rustls team). ring provider = GAP.
- [ ] No other ring usage. ring has no PQ support. List every path to it.
- [ ] openssl-sys >= 0.9.110 and the OpenSSL it links is 3.5 or newer, system
      and static builds alike.
- [ ] native-tls: depends on the system. Needs OpenSSL 3.5+. On macOS it has no
      PQ (Secure Transport). Flag macOS targets that use it.

Common crates
- [ ] reqwest: 0.13 supports PQC with the default rustls feature or with
      native-tls. On 0.12, check the TLS backend against the checks above.
- [ ] hyper-rustls: defaults to PQC with rustls 0.23.48.
- [ ] ureq >= 3.6.0 (default backend moved from ring to aws-lc-rs, rustls 0.23.48).
- [ ] quinn / quinn-proto: ring by default. Needs feature `rustls-aws-lc-rs`.
- [ ] rcgen: ring by default. Feature `aws_lc_rs` (ML-DSA only behind
      `aws_lc_rs_unstable`).
- [ ] Lower-level PQ crates, if the project needs them: RustCrypto `ml-kem`,
      `ml-dsa`, `slh-dsa`.

Toolchain and supply chain
- [ ] cargo: uses PQC by default on Linux since 1.89 (rustup builds). On macOS
      and Windows no cargo version uses PQC by default yet. Note which platforms
      our CI and developers use.
- [ ] rustup: 1.28.0 to 1.29.3 support but do not prefer PQ. 1.29.4 is planned
      to enable it by default. Report the installed version.
- [ ] CI runs `cargo audit` or `cargo deny` for RustSec advisories. If not,
      propose it.

## Phase 3: report and plan (then stop)
1. A one-paragraph verdict: is PQ key exchange active today, per binary and per
   platform? PROVEN, CANDIDATE or UNKNOWN.
2. A findings table: check, status, evidence, proposed fix.
3. The fix plan as exact Cargo.toml diffs:
   - bump rustls to >= 0.23.48, or re-enable `prefer-post-quantum`
   - switch the rustls provider from ring to aws-lc-rs
   - enable `rustls-aws-lc-rs` on quinn, `aws_lc_rs` on rcgen
   - upgrade ureq to >= 3.6.0
   - require OpenSSL 3.5+
   - add cargo-audit or cargo-deny to CI
4. Anything you could not determine.
Then wait for my approval.

## Phase 4: apply and verify (after approval)
1. Make only the approved changes.
2. `cargo build` for every target we ship, `cargo test`, `cargo clippy`.
3. Re-run the phase 1 commands and show that the gaps are gone.
4. Report: what changed, what was verified (with output), what remains open.
````

<script>
document.getElementById('copy-prompt').addEventListener('click', function () {
  var btn = this;
  var code = btn.closest('p').nextElementSibling.querySelector('code');
  navigator.clipboard.writeText(code.innerText).then(function () {
    btn.textContent = 'Copied';
    setTimeout(function () { btn.textContent = 'Copy prompt'; }, 2000);
  });
});
</script>

{{<include_md path="snippets/newsletter_call_to_action.md" />}}
