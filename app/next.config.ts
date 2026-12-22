import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    root: __dirname,
  },
  serverExternalPackages: [
    "@coral-xyz/anchor",
    "@solana/web3.js",
    "@solana/spl-token",
    "bigint-buffer",
    "bufferutil",
    "utf-8-validate",
  ],
};

export default nextConfig;