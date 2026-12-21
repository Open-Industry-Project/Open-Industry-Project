// The main view writes reversed perspective depth. Its z row is a multiple
// of the w row plus the constant that recovers distance along the view axis.
struct Camera {
    vp: mat4x4f,
    flags: vec4u,
}
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var depth: texture_depth_multisampled_2d;
@group(0) @binding(2) var contacts: texture_2d<f32>;

struct Screen {
    @builtin(position) position: vec4f,
    @location(0) @interpolate(flat) projection: vec4f,
}

@vertex
fn screen(@builtin(vertex_index) i: u32) -> Screen {
    let p = vec2f(f32((i<<1u)&2u), f32(i&2u));
    let rows = transpose(camera.vp);
    let bias = dot(rows[2].xyz,rows[3].xyz);
    let scale = rows[2].w - bias*rows[3].w;
    let size = vec2f(textureDimensions(depth));
    let pixel = 2./(size*vec2f(length(rows[0].xyz),length(rows[1].xyz)));
    return Screen(vec4f(2.*p-1.,0.,1.), vec4f(scale,bias,pixel));
}

fn distance_at(p: vec2i, proj: vec4f) -> f32 {
    return proj.x / max(1e-8, textureLoad(depth, p, 0) - proj.y);
}

// Pick the neighbour on the same surface at silhouettes. Each axis points
// in increasing pixel order, including when the nearer difference is behind.
fn slope(p: vec2i, axis: vec2i, z: f32, proj: vec4f, last: vec2i) -> f32 {
    let a = z - distance_at(max(p-axis,vec2i(0)),proj);
    let b = distance_at(min(p+axis,last),proj) - z;
    return select(b,a,any(p+axis>last) || (all(p>=axis) && abs(a)<abs(b)));
}

const radius = .22;

@fragment
fn estimate(s: Screen) -> @location(0) vec2f {
    let p = vec2i(s.position.xy)*2;
    let proj = s.projection;
    let z = distance_at(p,proj);
    let pixel = z*proj.zw;
    let span = min(40.,radius / pixel.y);
    if (span < 1.5 || textureLoad(depth,p,0) == 0.) { return vec2f(0.); }
    let size = textureDimensions(depth);
    let last = vec2i(size)-1;
    let ray = vec3f((vec2f(p)+.5 - .5*vec2f(size))*proj.zw,1.);
    let dx = slope(p,vec2i(1,0),z,proj,last);
    let dy = slope(p,vec2i(0,1),z,proj,last);
    // Expand the cross product so large depth jumps on both axes cancel
    // before rounding. This matters on thin rails against a distant wall.
    let g = vec2f(dx,dy)*pixel.yx;
    let normal = normalize(vec3f(g,-pixel.x*pixel.y-dot(g,ray.xy)));
    // Interleave four orientations across neighbouring cells. No frame noise
    // or history follows moving cargo or produces a different idle image.
    let turn = ((p.x & 2) + ((p.y & 2)>>1));
    let axis = array(vec2f(1,0),vec2f(0,1),vec2f(-1,0),vec2f(0,-1))[turn];
    let rotation = mat2x2f(axis,vec2f(-axis.y,axis.x));
    let taps = array(
        vec2f(.12,.03),vec2f(-.18,.12),vec2f(.03,-.31),vec2f(.24,.33),
        vec2f(-.49,-.08),vec2f(.52,-.34),vec2f(-.18,.7),vec2f(-.41,-.75));
    var shade = 0.;
    for (var i = 0; i < 8; i++) {
        let offset = clamp(round(rotation * taps[i] * span),vec2f(-p),vec2f(last-p));
        let q = p+vec2i(offset);
        let d = distance_at(q,proj);
        let delta = (d-z)*ray + vec3f(offset*(d*proj.zw),0.);
        let r2 = dot(delta,delta);
        let cosine = dot(delta,normal)*inverseSqrt(max(r2,1e-8));
        let weight = saturate(1.-r2/(radius*radius));
        shade += max(0.,cosine-.06)*weight;
    }
    return vec2f(shade/8.,z);
}

// Reject distant surfaces when enlarging the map. This keeps the outline
// of a dark rail from appearing on the wall behind it.
@fragment
fn composite(s: Screen) -> @location(0) vec4f {
    let p = vec2i(s.position.xy);
    let z = distance_at(p,s.projection);
    let cell = p/2;
    let step = clamp((p & vec2i(1))*2-1,-cell,vec2i(textureDimensions(contacts))-1-cell);
    let a = textureLoad(contacts,cell,0).xy;
    let b = textureLoad(contacts,cell+vec2i(step.x,0),0).xy;
    let c = textureLoad(contacts,cell+vec2i(0,step.y),0).xy;
    let d = textureLoad(contacts,cell+step,0).xy;
    let diff = abs(vec4f(a.y,b.y,c.y,d.y) - z);
    let weights = vec4f(1.,.67,.67,.45)*saturate(1.-diff/(.035+min(.03,z*s.projection.w*2.)));
    let shade = dot(weights,vec4f(a.x,b.x,c.x,d.x))/max(1.,dot(weights,vec4f(1.)));
    let strength = select(1.15, .72, camera.flags.y != 0u);
    return vec4f(0.,0.,0.,strength*min(.40,shade));
}
