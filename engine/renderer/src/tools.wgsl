@group(0) @binding(11) var mask: texture_2d<f32>;

struct Colored {
    @builtin(position) clip: vec4f,
    @location(0) color: vec4f,
}

fn tool_color(c: vec4f) -> vec4f {
    if (camera.manual_srgb != 0u) { return c; }
    let linear = pow((c.rgb + .055) / 1.055, vec3f(2.4));
    return vec4f(select(linear, c.rgb / 12.92, c.rgb <= vec3f(.04045)), c.a);
}

@vertex
fn selected(@location(0) pos: vec3f, row: Selected) -> Colored {
    let body = selected_instance(row);
    let clip = camera.vp * (body.model * vec4f(pos,1));
    return Colored(select(vec4f(2,2,2,1), clip, body.color.a > 0.), row.tint);
}

@fragment
fn write_mask(p: Colored) -> @location(0) vec4f {
    return p.color;
}

@vertex
fn screen(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
    let uv = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
    return vec4f(uv * 2. - 1., 0., 1.);
}

@fragment
fn edge(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let p = vec2i(pos.xy);
    let middle = textureLoad(mask,p,0);
    let dx = vec2i(1,0);
    let dy = vec2i(0,1);
    let a = textureLoad(mask,p+dx,0);
    let b = textureLoad(mask,p-dx,0);
    let c = textureLoad(mask,p+dy,0);
    let d = textureLoad(mask,p-dy,0);
    let near = max(max(a,b),max(c,d));
    let far = min(min(a.a,b.a),min(c.a,d.a));
    if (middle.a > 0.) {
        if (far == 0.) { return tool_color(middle); }
        return vec4f(0.);
    }
    return tool_color(near);
}

@vertex
fn mark(@location(0) ndc: vec2f, @location(1) tint: vec4f) -> Colored {
    return Colored(vec4f(ndc,0.,1.),tint);
}

@fragment
fn paint(p: Colored) -> @location(0) vec4f {
    return tool_color(p.color);
}

struct RulePoint {
    @builtin(position) clip: vec4f,
    @location(0) coord: vec2f,
}

// World reference independent of the visible warehouse and its floor height.
@vertex
fn ground(@builtin(vertex_index) i: u32) -> RulePoint {
    let uv = array<vec2f,6>(
        vec2f(-.5,-.5),vec2f(.5,-.5),vec2f(.5,.5),
        vec2f(-.5,-.5),vec2f(.5,.5),vec2f(-.5,.5)
    )[i] * camera.environment.w;
    return RulePoint(camera.vp * vec4f(uv.x,.002,uv.y,1.), uv);
}

@fragment
fn ruler(p: RulePoint) -> ViewPixel {
    let width = max(fwidth(p.coord), vec2f(.00001));
    let minor = rules(p.coord,width,camera.grid);
    let major = rules(p.coord,width,camera.grid * 10.);
    let axes = saturate(1. - abs(p.coord) / width);
    var colour = vec3f(.22,.27,.31);
    colour = mix(colour, vec3f(.15,.39,.83), axes.x);
    colour = mix(colour, vec3f(.83,.23,.15), axes.y);
    let coverage = max(max(.35 * minor,.55 * major),max(axes.x,axes.y));
    return view_pixel(tool_color(vec4f(colour,coverage)),p.clip);
}
