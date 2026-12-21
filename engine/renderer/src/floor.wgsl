// Reflect in building space so a rotated warehouse keeps its own walls.
@group(0) @binding(15) var<uniform> room: Room;
@group(0) @binding(16) var warehouse: texture_2d<f32>;
@group(0) @binding(17) var smooth_floor: sampler;
@group(0) @binding(18) var machinery: texture_2d<f32>;


// Filter neighbouring elevations together where the specular cone
// crosses a corner. Clamp before sampling to keep strips independent.
fn echo(uv: vec2f, offset: f32, size: f32, mip: f32, guard: f32) -> vec4f {
    let at = vec2f(uv.x, offset + clamp(uv.y * size,guard,size-guard));
    return textureSampleLevel(warehouse,smooth_floor,at,mip);
}

fn exit_distances(p: vec3f, d: vec3f, half: vec3f) -> vec3f {
    return (half - p * sign(d))/max(abs(d),vec3f(1e-5));
}
fn wall(hit: vec3f, along_x: bool, width: f32) -> vec4f {
    let side = select(0.,1.,along_x) + select(0.,2.,select(hit.z,hit.x,along_x)>0.);
    let uv = vec2f(.5+.5*select(hit.x,hit.z,along_x),hit.y);
    let size = width * select(room.wall_filter.x,room.wall_filter.y,along_x);
    let guard = clamp(size,.5,16.) / f32(textureDimensions(warehouse).y);
    return echo(uv,side*wall_strip,wall_strip,log2(clamp(size,1.,32.)),guard);
}

// Machinery can stand outside the hall. Resolve the exit point from
// the mirrored eye, preserving the openings in the cached elevations.
fn through_shell(world: vec3f) -> f32 {
    let p = local_direction(world-room.origin.xyz);
    let half = half_size();
    if (half.y <= 0. || all(abs(p) <= half)) { return 1.; }
    let eye = local_direction(camera.eye.xyz-room.origin.xyz)*vec3f(1,-1,1);
    let d = p-eye;
    let far = exit_distances(eye,d,half);
    let side = min(far.x,far.z);
    if (far.y <= side) { return 1.-room.lamp.y; }
    let hit = (eye + side*d)/half;
    return 1.-wall(hit,far.x<far.z,0.).a;
}

struct Enclosure {
    surface: vec4f,
    fixtures: vec3f,
    path: f32,
}

fn enclosure(pos: vec3f, ray: vec3f, rough: f32) -> Enclosure {
    let p = local_direction(pos - room.origin.xyz);
    let d = local_direction(ray);
    let half = half_size();
    if (half.y <= 0. || any(abs(p.xz) > half.xz)) { return Enclosure(vec4f(0), vec3f(0), 0.); }
    let far = exit_distances(p,d,half);
    let path = min(far.y,min(far.x,far.z));
    let hit = (p + path*d) / half;
    let wall_width = 0.88 + path*(.022 + 2.8*rough*rough);
    let roof_width = 0.88 + path*(.022 + .64*rough*rough);
    let level = clamp(log2(roof_width), 0., 5.);
    let band = min(roof_width,16.)/f32(textureDimensions(warehouse).y);
    let radius = .08 + path*(.007 + rough*rough*.45);
    let weights = 1. - smoothstep(vec3f(0),vec3f(radius),far-path);

    var light = vec4f(0.);
    if (weights.x > 0.) { light += weights.x * wall(hit,true,wall_width); }
    if (weights.z > 0.) { light += weights.z * wall(hit,false,wall_width); }
    if (weights.y > 0.) {
        let uv = roof_uv((hit.xz+1.)*half.xz,2.*half.xz);
        let roof = echo(uv,plan_start,plan_height,level,band);
        light += weights.y * vec4f(roof.rgb,room.lamp.y);
    }
    light /= dot(weights,vec3f(1.));
    // Light strips hang below the deck. Intersect their own plane even
    // when the ray reaches the wall before it reaches the roof.
    var glow = 0.;
    if (room.lamp.x > 0. && d.y > 0.) {
        let reach = room.lamp.x / d.y;
        let point = (p.xz + reach*d.xz) / half.xz;
        if (all(abs(point)<vec2f(1.))) {
            let uv = roof_uv((1.+point)*half.xz,2.*half.xz);
            let plan = vec2f(uv.x,plan_start+plan_height*uv.y);
            let mip = min(5., log2(1.+reach*(.12+1.15*rough*rough)));
            let edge = smoothstep(vec2f(0.),vec2f(.04), (1.-abs(point))*max(2.*half.xz/roof_span,vec2f(1.)));
            // The neighbouring wall has coverage in alpha, not lamp energy.
            let guard = min(exp2(mip),16.)/f32(textureDimensions(warehouse).y);
            let uv_lamp = vec2f(plan.x,max(plan_start+guard,plan.y));
            glow = textureSampleLevel(warehouse,smooth_floor,uv_lamp,mip).a * edge.x * edge.y;
        }
    }
    let fixtures = glow * vec3f(8.5,8.16,7.48);
    return Enclosure(vec4f(light.rgb * (2.*camera.environment.x), light.a), fixtures, path);
}

// Compose before AgX and before resolving the MSAA surface. Thin occluders,
// transparent objects and editor overlays never contribute floor samples.
@fragment
fn polished(p: Surface, @builtin(front_facing) front: bool) -> ViewPixel {
    let uv = p.uv.xy;
    let layer = p.layers.x & 255u;
    let tile = textureSample(maps,tiles,uv,layer).rgb;
    let finish = slab_finish(p,tile,dpdx(uv),dpdy(uv));
    if (!front && (p.layers.z & 32u) != 0u) { discard; }
    let n = vec3f(0,1,0);
    var sun = .94;
    if (camera.shadows != 0u && (p.layers.z & 16u) != 0u) { sun *= visibility(p.world,n); }
    let base = finish.rgb * lighting(n,sun).diffuse * (.31831*camera.environment.x);
    if (camera.environment.z < .5 || camera.eye.y <= p.world.y) { return view_pixel(display_dithered(base,1.,p.pos.xy),p.pos); }
    let direction = safe_unit(p.world-camera.eye.xyz);
    let ray = direction*vec3f(1,-1,1);
    let roughness = select(.35,f32((p.layers.z >> 18u) & 255u)/255.,(p.layers.z & 0x04000000u) != 0u);
    let rough = clamp(roughness+mix(.15,-.11,saturate(finish.a/1.4)),.04,1.);
    let peak = .25+.22*(1.-smoothstep(.0,.35,roughness));
    let fresnel = min(peak,.04+.96*pow(1.-ray.y,5.)) * (1.-.94*smoothstep(.35,1.,roughness));
    let shell_light = enclosure(p.world,ray,rough);
    let at = p.pos.xy/camera.raster.xy;
    // A steep change in coverage between neighbouring rollers shimmers
    // at grazing angles, even on a nearly polished floor.
    let footprint = mix(1.05,.2,smoothstep(.14,.36,ray.y));
    let level = max(footprint,log2(0.65 + f32(textureDimensions(machinery).y)*.049*rough*rough));
    var equipment = vec4f(0);
    if (camera.environment.z > 1.5) {
        // The last fifth of opacity identifies short paths. Use a narrower
        // footprint at a point of contact than on a high, distant surface.
        let core = textureSampleLevel(machinery,smooth_floor,at,0.);
        let contact = smoothstep(.80,1.,core.a);
        equipment = textureSampleLevel(machinery,smooth_floor,at,level*(1.-.74*contact));
    }
    // Premultiplied coverage keeps dark silhouettes in the reflection.
    // Soften distant wall and roof bounce on satin concrete while keeping
    // polished floors and ceiling fixtures crisp.
    let rough_fade = smoothstep(.05, .38, roughness);
    let wall_weight = mix(1., .58, rough_fade) * mix(1., .50, smoothstep(5., 26., shell_light.path) * rough_fade);
    let shell = (shell_light.surface.rgb - base * (.8*shell_light.surface.a)) * wall_weight + shell_light.fixtures;
    // A dim reflection can still obscure a wall or lamp. Reserve the
    // top of alpha for contact filtering, then recover its coverage.
    let coverage = saturate(equipment.a * 1.25);
    let light = shell * (1.-coverage) + equipment.rgb * 3. - base*(.52*equipment.a);
    return view_pixel(display_dithered(base + light * (fresnel * finish.a),1.,p.pos.xy),p.pos);
}

// Reflecting vertex positions keeps near contacts depth tested. The
// original UVs and roller phase still belong to the unreflected object.
@vertex
fn mirror_vertex(@location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f,
          @location(3) light_uv: vec2f, @location(4) tint: vec4f, row: Row) -> Surface {
    return surface_at(pos,normal,uv,light_uv,tint,row,true);
}

fn reflected_position(world: vec3f) -> vec4f {
    let m = vec3f(world.x,2.*camera.environment.y - world.y,world.z);
    // The slab is the near plane. Height / clip.w increases along a
    // reflected sightline, so the hardware can clip and depth test it.
    var clip = camera.vp*vec4f(m,1.);
    clip.z = .25*(world.y-camera.environment.y);
    return clip;
}

fn reflection_distance(world: vec3f) -> f32 {
    let h = max(0.,world.y - camera.environment.y);
    let dy = max(.001,camera.eye.y - camera.environment.y + h);
    return h * length(vec3f((world.xz - camera.eye.xz) / dy,1.));
}

@fragment
fn mirror_shade(p: Surface, @builtin(front_facing) front: bool) -> @location(0) vec4f {
    return mirror_color(p,front,true);
}

@fragment
fn mirror_front(p: Surface) -> @location(0) vec4f {
    return mirror_color(p,true,false);
}

fn mirror_color(p: Surface, front: bool, mask: bool) -> vec4f {
    let lit = radiance(p,front,false,mask,true);
    let path = reflection_distance(p.world);
    let contact = 1.-.20*smoothstep(0.,.7,path);
    let energy = 1.-.6*smoothstep(.5,18.,path);
    let visibility = (1.-smoothstep(11.,18.,path))*through_shell(p.world);
    return vec4f(lit.rgb*(.5*energy),1.)*(visibility*contact);
}
