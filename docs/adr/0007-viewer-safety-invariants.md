# The viewer's safety invariants

The viewer listens on loopback only, serves nothing outside the artifact root, refuses unknown host names, and always runs HTML artifacts sandboxed, both embedded and opened directly. A phone reaches it through Tailscale in front of the loopback port, never by binding a wider address. Artifacts are written by models, so the viewer treats every one as untrusted; these hold even where relaxing one would make a feature easier.
