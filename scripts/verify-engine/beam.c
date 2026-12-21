// Same operations and precision as castBeamRows and rayObb. No runtime or static data.
typedef struct { double x, y, z; } Vec;
typedef struct { double x, y, z, compound; } Shape;

static inline Vec rotate(double a, double b, double c, double w, double x, double y, double z) {
    double tx = 2 * (b*z - c*y), ty = 2 * (c*x - a*z), tz = 2 * (a*y - b*x);
    return (Vec){x + w*tx + (b*tz - c*ty), y + w*ty + (c*tx - a*tz), z + w*tz + (a*ty - b*tx)};
}

static inline Vec local(const float *p, double x, double y, double z) {
    return rotate(-p[3], -p[4], -p[5], p[6], x, y, z);
}

static inline int slab(double o, double d, double h, double *lo, double *hi) {
    if (__builtin_fabs(d) < 1e-9) return o >= -h && o <= h;
    double a = (-h - o) / d, b = (h - o) / d;
    if (a > b) { double tmp = a; a = b; b = tmp; }
    if (a > *lo) *lo = a;
    if (b < *hi) *hi = b;
    return *lo <= *hi;
}

// Each table starts with a count followed by position, quaternion and half extents.
static double pieces(const double *table, Vec o, Vec d) {
    int n = (int)*table++;
    double best = __builtin_inf();
    for (int i = 0; i < n; i++, table += 10) {
        Vec a = rotate(-table[3],-table[4],-table[5],table[6],o.x-table[0],o.y-table[1],o.z-table[2]);
        Vec v = rotate(-table[3],-table[4],-table[5],table[6],d.x,d.y,d.z);
        double lo = -__builtin_inf(), hi = __builtin_inf();
        if (!slab(a.x,v.x,table[7],&lo,&hi) || !slab(a.y,v.y,table[8],&lo,&hi)
            || !slab(a.z,v.z,table[9],&lo,&hi) || hi < 0) continue;
        if (lo < 0) lo = 0;
        if (lo < best) best = lo;
    }
    return best;
}

// A compound value of one routes the query through Rust cargo geometry.
int beam(const float *poses, const Shape *shapes, const unsigned *rows, unsigned n,
         double x, double y, double z, double dx, double dy, double dz,
         double range, double *distance, int r0, int r1, int r2, int r3) {
    double best = __builtin_inf();
    int hit = -1;
    for (unsigned k = 0; k < n; ++k) {
        unsigned i = rows ? rows[k] : r0 < 0 ? k : k == 0 ? r0 : k == 1 ? r1 : k == 2 ? r2 : r3;
        const float *p = poses + 7*i;
        const Shape *s = shapes + i;
        double a = p[0]-x, b = p[1]-y, c = p[2]-z;
        double r2 = s->x*s->x + s->y*s->y + s->z*s->z;
        double w2 = a*a + b*b + c*c, t = a*dx + b*dy + c*dz;
        if (t < 0 && w2 > r2) continue;
        if (t > range && (t-range)*(t-range) > r2) continue;
        if (w2 - t*t > r2) continue;
        Vec o = local(p, -a, -b, -c), d = local(p, dx, dy, dz);
        double lo = -__builtin_inf(), hi = __builtin_inf();
        if (!slab(o.x,d.x,s->x,&lo,&hi) || !slab(o.y,d.y,s->y,&lo,&hi)
            || !slab(o.z,d.z,s->z,&lo,&hi) || hi < 0) continue;
        if (lo < 0) lo = 0;
        if (lo > range || lo >= best) continue;
        if (s->compound == 1) return -2;
        if (s->compound > 1) {
            lo = pieces((const double *)(unsigned)s->compound, o, d);
            if (lo > range || lo >= best) continue;
        }
        best = lo;
        hit = i;
    }
    *distance = best;
    return hit;
}
