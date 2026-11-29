import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // React Compiler 的两条检查属于渲染性能提示（同步 setState、render 期调用非纯函数），
      // 当前后台/表单组件大量依赖这些写法：先降级为 warning 纳入统计，
      // 等重构时再逐处消除，避免上线前做高风险结构调整。
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/purity": "warn",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 构建产物：vinext 输出到 dist/，不能当源码 lint（压缩后的 bundle 会报大量假错误）
    "dist/**",
    ".vinext/**",
    ".wrangler/**",
  ]),
]);

export default eslintConfig;
