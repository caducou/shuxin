/* 生成管理员密码的 PBKDF2 哈希（带独立随机盐），输出可直接写入 Worker Secret：
     node worker/hash-admin-password.mjs '你的管理员密码'
   或通过环境变量传入，避免出现在 shell 历史里：
     ADMIN_PASSWORD='…' node worker/hash-admin-password.mjs
   输出格式：pbkdf2-sha256$<iterations>$<salt>$<hash>（base64url） */
import { pbkdf2Sync, randomBytes } from 'node:crypto';

const ITERATIONS = 100000;
const password = process.argv[2] || process.env.ADMIN_PASSWORD || '';
if (!password) {
  console.error('用法: node worker/hash-admin-password.mjs <管理员密码>');
  console.error('  或: ADMIN_PASSWORD=<管理员密码> node worker/hash-admin-password.mjs');
  process.exit(1);
}

const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
console.log('pbkdf2-sha256$' + ITERATIONS + '$' + salt.toString('base64url') + '$' + hash.toString('base64url'));
