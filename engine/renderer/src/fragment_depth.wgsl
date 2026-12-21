// Some GL drivers round the converted [-w, w] clip coordinate before
// recovering window depth. Recover it from reciprocal distance instead.
struct ViewPixel {
    @location(0) color: vec4f,
    @builtin(frag_depth) depth: f32,
}

fn view_pixel(color: vec4f, pos: vec4f) -> ViewPixel {
    if (camera.eye.w == 0.) { return ViewPixel(color,pos.z); }
    let rows = transpose(camera.vp);
    let bias = dot(rows[2].xyz,rows[3].xyz);
    let scale = rows[2].w - bias*rows[3].w;
    let z = scale*pos.w + bias;
    if (z < 0.) { discard; }
    return ViewPixel(color,z);
}
