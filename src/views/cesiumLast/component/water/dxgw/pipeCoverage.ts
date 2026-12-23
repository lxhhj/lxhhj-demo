// 输入为有符号的横向距离，先对距离求导，再取绝对值，避免细线中心的导数抵消。
export const pipeCoverage = `
float pipeCoverage(float lateral, float radius) {
  float aa = max(0.5 * fwidth(lateral), 0.00001);
  return 1.0 - smoothstep(radius - aa, radius + aa, abs(lateral));
}`
