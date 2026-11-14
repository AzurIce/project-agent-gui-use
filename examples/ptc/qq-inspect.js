// Run with --module-dir ptc. Read-only; does not launch, navigate, send or react.
const {qq} = await import("@local/qq.js");
return await qq.summary();
