// Linear light shared by the live view, the mirrored view and the cached shell.
const main_light = vec3f(-.242,.94,.242);
const fill_light = vec3f(10,14,-10) * .05025189;

struct Lighting {
    diffuse: vec3f,
    sky: vec3f,
    key: vec3f,
    fill: vec3f,
}

fn lighting(n: vec3f, key: f32) -> Lighting {
    let sky = mix(vec3f(.323,.301,.257),vec3f(.635,.718,.823),n.y * .5 + .5);
    let a = 2.1*vec3f(1,.896,.745)*key;
    let b = vec3f(.723,.791,.887)*max(dot(n,fill_light),0.);
    return Lighting(sky+a+b, sky, a, b);
}
