// Run with --module-dir ptc. Reads the current foreground application; never taps a menu.
const {readMenu} = await import("@local/example/index.js");
return await readMenu();
