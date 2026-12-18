const port = Number(process.env.PORT ?? 3000);
const env = process.env.NODE_ENV ?? "development";

console.log(
  `[SillitasApp Backend] Base Node.js ${process.version} lista (${env}) — puerto objetivo: ${port}`,
);
