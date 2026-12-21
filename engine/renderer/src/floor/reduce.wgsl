@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var smooth_texels: sampler;

struct Screen {
    @builtin(position) clip: vec4f,
    @location(0) uv: vec2f,
}
@vertex
fn triangle(@builtin(vertex_index) i: u32) -> Screen {
    let p = vec2f(f32((i << 1u) & 2u),f32(i & 2u));
    return Screen(vec4f(p*2.-1.,0.,1.),vec2f(p.x,1.-p.y));
}
@fragment
fn reduce(p: Screen) -> @location(0) vec4f {
    return textureSampleLevel(source,smooth_texels,p.uv,0.);
}

// A separable [1, 3, 3, 1] kernel reduces subpixel motion of mesh and casters.
// Each of the four bilinear samples covers four source pixels.
@fragment
fn tent(p: Screen) -> @location(0) vec4f {
    let d = vec2f(.75)/vec2f(textureDimensions(source));
    let e = vec2f(d.x,-d.y);
    return .25*(textureSampleLevel(source,smooth_texels,p.uv+d,0.) +
                textureSampleLevel(source,smooth_texels,p.uv-d,0.) +
                textureSampleLevel(source,smooth_texels,p.uv+e,0.) +
                textureSampleLevel(source,smooth_texels,p.uv-e,0.));
}
