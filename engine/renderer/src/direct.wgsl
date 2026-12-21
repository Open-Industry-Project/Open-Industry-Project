// Downlevel adapters fetch the same instance and material words as vertex attributes.
struct Row {
    @location(5) included: u32,
    @location(6) x: vec4f,
    @location(7) y: vec4f,
    @location(8) z: vec4f,
    @location(9) translation: vec4f,
    @location(10) color: vec4f,
    @location(11) appearance: vec4u,
}
fn instance_of(row: Row) -> Instance {
    return Instance(mat4x4f(row.x,row.y,row.z,row.translation),row.color);
}
fn material_of(row: Row) -> Material {
    let a = row.appearance;
    return Material(a.x,a.y,a.z,a.w);
}
fn submitted(clip: vec4f, row: Row) -> vec4f {
    let flags = row.appearance.z;
    let shadow = camera.cull == 2u && (flags & 8u) == 0u;
    let hidden = (camera.cull & 4u) != 0u && (flags & 512u) != 0u;
    let excluded = (camera.cull & 8u) != 0u && row.included == 0u;
    return select(clip,vec4f(2,2,2,1),shadow || hidden || excluded || row.color.a <= 0.);
}

struct Selected {
    @location(1) index: u32,
    @location(2) tint: vec4f,
    @location(6) x: vec4f,
    @location(7) y: vec4f,
    @location(8) z: vec4f,
    @location(9) translation: vec4f,
    @location(10) color: vec4f,
}
fn selected_instance(row: Selected) -> Instance {
    return Instance(mat4x4f(row.x,row.y,row.z,row.translation),row.color);
}

// Supplying a constant finish once per draw avoids expensive flat
// interpolation on large instanced WebGL meshes.
@group(0) @binding(14) var<uniform> finish_words: vec4u;
struct Repeated {
    @builtin(position) pos: vec4f,
    @location(0) @interpolate(perspective, centroid) normal: vec3f,
    @location(1) color: vec4f,
    @location(2) world: vec3f,
    @location(3) uv: vec4f,
    @location(6) coord: vec3f,
}
@vertex
fn repeated_vertex(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
          @location(3) light_uv: vec2f, @location(4) tint: vec4f, row: Row) -> Repeated {
    return repeated(surface_at(pos,normal,uv,light_uv,tint,row,false));
}

@vertex
fn repeated_reflection(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
          @location(3) light_uv: vec2f, @location(4) tint: vec4f, row: Row) -> Repeated {
    return repeated(surface_at(pos,normal,uv,light_uv,tint,row,true));
}

fn repeated(p: Surface) -> Repeated {
    return Repeated(p.pos,p.normal,p.color,p.world,p.uv,p.coord);
}
fn repeated_surface(p: Repeated) -> Surface {
    return Surface(p.pos,p.normal,p.color,p.world,p.uv,finish_words.xyz,bitcast<f32>(finish_words.w),p.coord);
}
@fragment
fn repeated_solid(p: Repeated, @builtin(front_facing) front: bool) -> ViewPixel {
    return shade_material(repeated_surface(p),front,false,false);
}
@fragment
fn repeated_mirror(p: Repeated, @builtin(front_facing) front: bool) -> @location(0) vec4f {
    return mirror_color(repeated_surface(p),front,true);
}
@fragment
fn repeated_mirror_front(p: Repeated) -> @location(0) vec4f {
    return mirror_color(repeated_surface(p),true,false);
}
@fragment
fn repeated_mask(p: Repeated, @builtin(front_facing) front: bool) -> ViewPixel {
    return shade_material(repeated_surface(p),front,false,true);
}
