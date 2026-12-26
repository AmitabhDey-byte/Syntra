export function syntraEnv(name, env = process.env) {
  return env[`SYNTRA_${name}`] ?? env[`RELAY_${name}`];
}
