// One orthographic view per piece. The four wall strips share a depth
// attachment with the roof plan. Each strip ends on a 32-texel boundary.
@group(0) @binding(0) var<uniform> room: Room;
@group(0) @binding(1) var maps: texture_2d_array<f32>;
@group(0) @binding(2) var tiles: sampler;

struct Piece {
    @builtin(position) clip: vec4f,
    @location(0) uv: vec4f,
    @location(1) face_uv: vec2f,
    @location(2) normal: vec3f,
    @location(3) color: vec4f,
    @location(4) @interpolate(flat) mat: vec4u,
}
@vertex
fn project(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
           @location(3) light_uv: vec2f, @location(4) x: vec4f, @location(5) y: vec4f,
           @location(6) z: vec4f, @location(7) origin: vec4f, @location(8) color: vec4f,
           @location(9) mat: vec4u) -> Piece {
    let world = mat4x4f(x,y,z,origin) * vec4f(pos,1);
    let v = world.xyz - room.origin.xyz;
    let p = local_direction(v);
    let size = half_size();
    let q = p / size;
    let face = (mat.z >> 10u) & 7u;
    let span = 2.*size.xz;
    let tile = p.xz + size.xz;
    // The middle rows collapse to a line, leaving both ends at full scale.
    let skip = clamp(tile.y - .5*roof_span.y,0.,max(0.,span.y-roof_span.y));
    var at = vec2f(tile.x,tile.y-skip)/min(span,roof_span);
    var start = plan_start;
    var height = plan_height;
    var depth = p.y - size.y;
    if (face != 5u) {
        let side = face == 2u || face == 4u;
        let sign_out = select(-1.,1.,face > 2u);
        at = vec2f(.5+.5*select(q.x,q.z,side),q.y);
        depth = select(p.z,p.x,side)*sign_out - select(size.z,size.x,side);
        height = wall_strip;
        start = height*f32(face-1u);
    }
    let coord = vec2f(at.x,start + height*at.y);
    let clip = vec4f(coord*vec2f(2,-2)+vec2f(-1,1),.5 + depth*.035,1.);
    let n = mat3x3f(cross(y.xyz,z.xyz),cross(z.xyz,x.xyz),cross(x.xyz,y.xyz)) * normal;
    return Piece(select(clip,vec4f(2,2,2,1),color.a == 0.),vec4f(uv,light_uv),at,n,color,mat);
}

@fragment
fn paint(p: Piece) -> @location(0) vec4f {
    let tile = textureSample(maps,tiles,p.uv.xy,p.mat.x);
    let baked = textureSample(maps,tiles,p.uv.zw,p.mat.y);
    if (any(p.face_uv < vec2f(0)) || any(p.face_uv > vec2f(1)) || tile.a < .49) { discard; }
    let albedo = select(p.color.rgb,tile.rgb * p.color.rgb,p.mat.x != 0u);
    let flags = p.mat.z;
    let roof = ((flags >> 10u) & 7u) == 5u;
    if ((flags & 4u) != 0u && roof) {
        return vec4f(0,0,0,dot(albedo,vec3f(.2126,.7152,.0722)));
    }
    let n = p.normal * inverseSqrt(max(1e-15,dot(p.normal,p.normal)));
    var lit = albedo * lighting(n,max(0.,dot(n,main_light))).diffuse * .31831;
    if (p.mat.y != 0u) { lit = albedo * baked.rgb * bitcast<f32>(p.mat.w) * .31831; }
    if ((flags & 4u) != 0u) { lit = albedo; }
    // The static capture has no alpha blend or clear sky. Composite translucent
    // window glass over the sky here; abs() preserves cutaway walls.
    if ((flags & 128u) != 0u) { lit = mix(room.sky.rgb, lit, saturate(abs(p.color.a))); }
    // Wall alpha is coverage. Roof alpha stores the fixture map instead.
    return vec4f(lit*.5,select(1.,0.,roof));
}
