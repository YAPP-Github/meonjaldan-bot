import { loadConfig } from './config';
import { buildServer } from './server';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  const { app, http } = buildServer(config);

  // 토큰이 맞는지 시작할 때 한 번 확인한다.
  try {
    const auth = await app.client.auth.test();
    app.logger.info(`Slack 연결됨: 워크스페이스=${auth.team} 봇=${auth.user}`);
  } catch (err) {
    app.logger.error(`Slack 토큰 확인 실패: ${(err as { data?: { error?: string } }).data?.error ?? err}`);
    process.exit(1);
  }

  const server = http.listen(config.port, config.host, () => {
    app.logger.info(`meonjaldan-bot 시작: http://${config.host}:${config.port}`);
    app.logger.info(`허용 채널: ${[...config.channels.keys()].join(', ')}`);
  });

  const shutdown = (signal: string) => {
    app.logger.info(`${signal} 받음, 종료합니다`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main();
