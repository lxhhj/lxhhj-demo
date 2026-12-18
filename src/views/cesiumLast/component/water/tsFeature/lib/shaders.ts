import {colors} from './feature-data'

const palette = colors.map(hex => `vec3(${hex.slice(1).match(/../g)!.map(c => parseInt(c,16).toFixed(1)).join(',')}) / 255.0`)
export const vertex = `
in vec3 a_pos;
in vec3 a_end;
in vec2 a_corner;
in float a_id;
in vec4 a_pick;
uniform sampler2D u_data;
uniform float u_fraction, u_max, u_size, u_angle, u_selected;
uniform int u_kind;
uniform bool u_steps;
out vec2 v_corner;
out vec4 v_pick;
out vec4 v_color;
void main(){
  vec4 p = czm_modelViewProjection * vec4(a_pos, 1.0);
  bool selected = a_id == u_selected;
  float radius = (u_size * 0.5 + (selected ? 2.0 : 0.0)) * czm_pixelRatio;
  vec2 offset = vec2(0.0);
  if(u_kind == 0){
    float s = sin(u_angle), c = cos(u_angle);
    offset = mat2(c,s,-s,c) * a_corner * radius;
  } else if(u_kind == 1){
    vec4 q = czm_modelViewProjection * vec4(a_end, 1.0);
    vec2 d = (q.xy/q.w - p.xy/p.w) * czm_viewport.zw;
    vec2 dir = d / max(length(d), 0.00001);
    if(a_corner.x > 0.0) p = q;
    offset = (vec2(-dir.y, dir.x) * a_corner.y + dir * a_corner.x * 0.25) * radius;
  }
  p.xy += 2.0 * offset * p.w / czm_viewport.zw;
  gl_Position = p;
  v_corner = a_corner;
  v_pick = a_pick;
  int id = int(a_id);
  vec2 values = texelFetch(u_data, ivec2(id % 256, id / 256), 0).rg;
  float value = mix(values.r, values.g, u_fraction);
  float t = clamp(value / max(u_max, 1e-20), 0.0, 1.0);
  vec3 palette[6] = vec3[6](${palette.join(',')});
  float f = u_steps ? floor(t*6.0) : t*5.0;
  int i = min(int(f), 5);
  vec3 rgb = mix(palette[i], palette[min(i+1,5)], fract(f));
  v_color = vec4(selected ? vec3(0.25,1.0,1.0) : rgb, u_kind == 2 ? 0.76 : 1.0);
}`
export const fragment = `
in vec2 v_corner;
in vec4 v_color;
in vec4 v_pick;
uniform int u_shape;
void main(){
  if(u_shape == 1 && dot(v_corner,v_corner)>1.0) discard;
  if(u_shape == 2 && abs(v_corner.x)*2.0 + v_corner.y > 1.0) discard;
  out_FragColor = v_color;
}`
