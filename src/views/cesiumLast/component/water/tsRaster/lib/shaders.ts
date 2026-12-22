import {ColorMappingTypeCode, RenderSamplingCode} from "./common";
import {glsl_pack} from "./pack";
import {glsl_color_mapping_classbreak, glsl_color_mapping_gradient, glsl_color_mapping_unique} from "./color-mapping";

//贴在椭球面上的瓦片: positionHigh/Low 为分帧坐标(避免ECEF大坐标的浮点精度问题), st 为瓦片纹理坐标(v=0在北)
export const TILE_VERTEX_SHADER = `
in vec3 positionHigh;
in vec3 positionLow;
in vec2 st;
out vec2 v_uv;
void main(){
    v_uv = st;
    vec4 p = czm_translateRelativeToEye(positionHigh, positionLow);
    gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

export const TILE_FRAGMENT_SHADER = `
precision highp float;

#define MAPPING_GRADIENT ${ColorMappingTypeCode.gradient.toFixed(1)}
#define MAPPING_CLASS_BREAK ${ColorMappingTypeCode["class-break"].toFixed(1)}
#define MAPPING_UNIQUE_VALUE ${ColorMappingTypeCode["unique-value"].toFixed(1)}
#define RENDER_SAMPLING_NEAREST ${RenderSamplingCode["nearest"].toFixed(1)}
#define RENDER_SAMPLING_LINEAR ${RenderSamplingCode["linear"].toFixed(1)}
#define CLASS_BREAK_COUNT __CLASS_BREAK_COUNT__

uniform sampler2D u_tex1; //前一时刻的瓦片
uniform sampler2D u_tex2; //后一时刻的瓦片
uniform vec4 u_decode1; //标量: [min,max,_,_]; 矢量: [umin,umax,vmin,vmax]
uniform vec4 u_decode2;
uniform vec2 u_enable; //两帧纹理是否可用
uniform vec2 u_texSize; //瓦片纹理尺寸
uniform float u_lerp; //时间插值百分比
uniform float u_mode; //0=标量瓦片, 1=矢量瓦片(背景)
uniform float u_alpha; //背景透明度(仅矢量)
uniform float u_opacity; //图层透明度
uniform float u_sampling; //渲染采样方式
uniform float u_showDebugBorder;

uniform float u_cmType; //映射类型
uniform sampler2D u_cmTex; //色带纹理
uniform vec2 u_cmRange; //色带映射值域[min,max] (仅gradient)
uniform vec2 u_cmTrunc; //是否截断头/尾
uniform float u_cmUniqueCount; //唯一值个数 (仅unique)

in vec2 v_uv;

${glsl_pack}
${glsl_color_mapping_gradient}
${glsl_color_mapping_classbreak}
${glsl_color_mapping_unique}

vec4 mappingColor(float value){
    if(u_cmType == MAPPING_GRADIENT){
        return mappingcolor_gradient(u_cmTex, value, u_cmRange, u_cmTrunc.x > 0.5, u_cmTrunc.y > 0.5);
    }
    if(u_cmType == MAPPING_CLASS_BREAK){
        return mappingcolor_classbreak(u_cmTex, value, u_cmTrunc.x > 0.5, u_cmTrunc.y > 0.5);
    }
    return mappingcolor_unique(u_cmTex, value, u_cmUniqueCount);
}

// ---------- 标量瓦片: rgb=打包的归一化值, a=有效掩膜 ----------
vec2 samplerDecodeValue(sampler2D tex, vec2 uv, vec2 decodeRange){
    vec4 raw = texture(tex, uv);
    if(raw.a < 0.5){
        return vec2(0.0);
    }else{
        float nv = unpackRGBToNormalizeFloat(raw.rgb);
        float result = mix(decodeRange.x, decodeRange.y, clamp(nv, 0.0, 1.0));
        if(u_cmType == MAPPING_UNIQUE_VALUE){
            result = floor(result + 0.5);
        }
        return vec2(result, 1);
    }
}
vec2 lookupValue(sampler2D tex, vec2 uv, vec2 decodeRange){
    vec2 onePixel = 1.0 / u_texSize;
    //夹到最外侧纹素中心, 避免边缘外推
    uv = clamp(uv, onePixel * 0.5, 1.0 - onePixel * 0.5);
    vec2 uv0 = floor(uv / onePixel) * onePixel + onePixel * 0.5;
    if(u_cmType == MAPPING_UNIQUE_VALUE || u_sampling == RENDER_SAMPLING_NEAREST){
        return samplerDecodeValue(tex, uv0, decodeRange);
    }else{
        vec2 offset = vec2(
            uv.x > uv0.x ? 1.0 : -1.0,
            uv.y > uv0.y ? 1.0 : -1.0
        );
        vec2 uv1 = uv0 + offset * onePixel * vec2(1,0);
        vec2 uv2 = uv0 + offset * onePixel * vec2(0,1);
        vec2 uv3 = uv0 + offset * onePixel * vec2(1,1);

        vec2 v0 = samplerDecodeValue(tex, uv0, decodeRange);
        vec2 v1 = samplerDecodeValue(tex, uv1, decodeRange);
        vec2 v2 = samplerDecodeValue(tex, uv2, decodeRange);
        vec2 v3 = samplerDecodeValue(tex, uv3, decodeRange);

        vec4 mask = vec4(v0.y, v1.y, v2.y, v3.y);
        if(any(equal(mask, vec4(0)))){
            return v0;
        }else{
            float v01 = mix(v0.x, v1.x, (uv.x - uv0.x) / (uv1.x - uv0.x));
            float v23 = mix(v2.x, v3.x, (uv.x - uv2.x) / (uv3.x - uv2.x));
            float v = mix(v01, v23, (uv.y - uv0.y) / (uv2.y - uv0.y));
            return vec2(v, 1);
        }
    }
}
vec4 getScalarColor(vec2 uv){
    vec2 v1 = u_enable.x > 0.5 ? lookupValue(u_tex1, uv, u_decode1.xy) : vec2(0);
    vec2 v2 = u_enable.y > 0.5 ? lookupValue(u_tex2, uv, u_decode2.xy) : vec2(0);
    vec4 color1 = v1.y > 0.5 ? mappingColor(v1.x) : vec4(0);
    vec4 color2 = v2.y > 0.5 ? mappingColor(v2.x) : vec4(0);
    return mix(color1, color2, u_lerp);
}

// ---------- 矢量瓦片: rg=u, ba=v, (1,1)代表0(无数据) ----------
vec2 decodeVector(sampler2D tex, vec2 uv, vec4 decodeRange){
    vec4 raw = texture(tex, uv);
    bool isZeroU = raw.r == 1.0 && raw.g == 1.0;
    bool isZeroV = raw.b == 1.0 && raw.a == 1.0;
    float u = mix(decodeRange.x, decodeRange.y, clamp(unpackRGToNormalizeFloat(raw.rg), 0.0, 1.0));
    float v = mix(decodeRange.z, decodeRange.w, clamp(unpackRGToNormalizeFloat(raw.ba), 0.0, 1.0));
    return vec2(isZeroU ? 0.0 : u, isZeroV ? 0.0 : v);
}
vec2 lookupVector(sampler2D tex, vec2 uv, vec4 decodeRange){
    vec2 onePixel = 1.0 / u_texSize;
    uv = clamp(uv, onePixel * 0.5, 1.0 - onePixel * 0.5);
    vec2 uv0 = floor(uv / onePixel) * onePixel + onePixel * 0.5;
    if(u_sampling == RENDER_SAMPLING_NEAREST){
        return decodeVector(tex, uv0, decodeRange);
    }
    vec2 offset = vec2(
        uv.x > uv0.x ? 1.0 : -1.0,
        uv.y > uv0.y ? 1.0 : -1.0
    );
    vec2 uv1 = uv0 + offset * onePixel * vec2(1,0);
    vec2 uv2 = uv0 + offset * onePixel * vec2(0,1);
    vec2 uv3 = uv0 + offset * onePixel * vec2(1,1);
    vec2 v0 = decodeVector(tex, uv0, decodeRange);
    vec2 v1 = decodeVector(tex, uv1, decodeRange);
    vec2 v2 = decodeVector(tex, uv2, decodeRange);
    vec2 v3 = decodeVector(tex, uv3, decodeRange);
    vec2 v01 = mix(v0, v1, (uv.x - uv0.x) / (uv1.x - uv0.x));
    vec2 v23 = mix(v2, v3, (uv.x - uv2.x) / (uv3.x - uv2.x));
    return mix(v01, v23, (uv.y - uv0.y) / (uv2.y - uv0.y));
}
vec4 getVectorColor(vec2 uv){
    vec2 v1 = u_enable.x > 0.5 ? lookupVector(u_tex1, uv, u_decode1) : vec2(0.0);
    vec2 v2 = u_enable.y > 0.5 ? lookupVector(u_tex2, uv, u_decode2) : vec2(0.0);
    float value = length(mix(v1, v2, u_lerp));
    vec4 color = mappingColor(value);
    return value == 0.0 ? vec4(0) : vec4(color.rgb, u_alpha * color.a);
}

void main(){
    vec4 color = u_mode > 0.5 ? getVectorColor(v_uv) : getScalarColor(v_uv);
    if(u_showDebugBorder > 0.5){
        float edge = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y));
        float pixel = max(fwidth(v_uv.x), fwidth(v_uv.y));
        if(edge < pixel) color = vec4(0.0, 0.0, 0.0, 1.0);
    }
    out_FragColor = vec4(color.rgb, color.a * u_opacity);
}`;

//实例化箭头: a_corner 为图片像素坐标(x右y下), i_* 为逐实例属性
export const ARROW_VERTEX_SHADER = `
in vec2 a_corner;
in vec3 i_positionHigh;
in vec3 i_positionLow;
in vec3 i_dir; //单位方向(世界坐标, 沿流向)
in vec3 i_left; //单位方向(世界坐标, 流向左侧)
in float i_size; //世界尺寸(米)
in vec4 i_color;
uniform float u_aspect; //箭头图片宽高比
out vec2 v_uv;
out vec4 v_color;
void main(){
    v_uv = vec2(a_corner.x, 1.0 - a_corner.y);
    v_color = i_color;
    vec2 o = vec2(a_corner.x * 2.0 - 1.0, 1.0 - a_corner.y * 2.0);
    vec3 offset = (i_dir * o.x + i_left * o.y / u_aspect) * (i_size * 0.5);
    vec4 p = czm_translateRelativeToEye(i_positionHigh, i_positionLow);
    p.xyz += offset;
    gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

export const ARROW_FRAGMENT_SHADER = `
precision highp float;
uniform sampler2D u_arrow;
uniform float u_useImageColor; //1=使用箭头图片自身颜色
uniform float u_opacity;
in vec2 v_uv;
in vec4 v_color;
void main(){
    vec4 arrow = texture(u_arrow, v_uv);
    if(arrow.a < 0.01) discard;
    vec3 rgb = u_useImageColor > 0.5 ? arrow.rgb * v_color.rgb : v_color.rgb;
    out_FragColor = vec4(rgb, arrow.a * v_color.a * u_opacity);
}`;
