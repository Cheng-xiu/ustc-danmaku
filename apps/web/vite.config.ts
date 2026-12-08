import { defineConfig } from 'vite';
import { embedModels } from './src/content/embed-models.mjs';
// 构建开始时把 src/content/models/*.udnn 同步进 embedded.json（内容不变不写盘）；单文件构建随后直接打包该 JSON。
const embedContentModels = { name: 'ustc-embed-models', buildStart() { embedModels(); } };
export default defineConfig({ base: './', plugins: [embedContentModels], build: { target: 'es2022', rollupOptions: { input: { game:'index.html', bench:'bench.html' } } } });
