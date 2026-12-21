struct ViewPixel {
    @location(0) color: vec4f,
}

fn view_pixel(color: vec4f, pos: vec4f) -> ViewPixel {
    return ViewPixel(color);
}
