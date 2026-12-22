// Every type, text form, array shape, import and task kind of docs/controller-module.md.
#include <stdint.h>
#define IMPORT(m, n) __attribute__((import_module(m), import_name(#n)))
#define EXPORT(n) __attribute__((export_name(#n)))
IMPORT("oip", now_ns) int64_t now_ns(void);
IMPORT("oip", print) void print(const char *text, int32_t length);
#define F1(n) IMPORT("oip", n) double n(double); IMPORT("oip", n##f) float n##f(float);
#define F2(n) IMPORT("oip", n) double n(double, double); IMPORT("oip", n##f) float n##f(float, float);
F1(sin) F1(cos) F1(tan) F1(asin) F1(acos) F1(atan) F1(exp) F1(log) F1(log10) F1(round)
F2(pow) F2(atan2) F2(fmod)
#define WASI IMPORT("wasi_snapshot_preview1",
WASI random_get) int32_t random_get(void *, int32_t);
WASI clock_time_get) int32_t clock_time_get(int32_t, int64_t, int64_t *);
WASI fd_write) int32_t fd_write(int32_t, const void *, int32_t, int32_t *);
WASI environ_sizes_get) int32_t environ_sizes_get(int32_t *, int32_t *);

struct Text { uint16_t length; char data[10]; };
struct After { char data[10]; uint16_t length; };
struct Wide { uint16_t length; uint16_t data[6]; };
struct Belt { int16_t speed; uint8_t on; };
struct All {
  uint8_t eye, run, flag, bits;          /* 4096 */
  int8_t sint; uint8_t usint;            /* 4100 */
  int16_t integer;                       /* 4102 */
  uint16_t uint; uint16_t word;          /* 4104 */
  int32_t count;                         /* 4108 */
  uint32_t udint, dword;                 /* 4112 */
  float real, out;                       /* 4120 */
  int64_t lint; uint64_t ulint;          /* 4128 */
  double lreal;                          /* 4144 */
  int64_t time; int32_t milli;           /* 4152 */
  int32_t slow;                          /* 4164 */
  int64_t date;                          /* 4168 */
  struct Text text;                      /* 4176 */
  char zero[10];                         /* 4188 */
  struct After after;                    /* 4198 */
  struct Wide wide;                      /* 4210 */
  int16_t table[6];                      /* 4224 */
  struct Belt belts[3];                  /* 4236 */
  uint8_t letter;                        /* 4248 */
  int32_t events;                        /* 4252 */
  double math[16];                       /* 4256 */
  int64_t wall; uint8_t noise[8];        /* 4384 */
  int32_t told, last[4];                 /* 4400 */
};
#define P (*(struct All *)4096)
static uint32_t held;
static int32_t hidden;

EXPORT(oip_interface) int32_t interface(void) { return 1; }
EXPORT(oip_init) void init(void) {
  P.real = 1.5f;
  P.integer = -7;
  P.wide.length = 2;
  P.wide.data[0] = 0xd83d;
  P.wide.data[1] = 0xde00;
  P.zero[0] = 'o'; P.zero[1] = 'k';
  for (int i = 0; i < 6; i++) P.table[i] = i * 100;
  static const char hello[] = "ready\n";
  struct { const char *at; int32_t size; } row = { hello, 6 };
  int32_t wrote;
  fd_write(1, &row, 1, &wrote);
}
static void calculate(void) {
  double x = P.count * 0.37 - 3.0;
  float y = (float)x * 0.5f;
  double *m = P.math;
  m[0] = sin(x) + sinf(y);
  m[1] = cos(x) + cosf(y);
  m[2] = tan(x) + tanf(y);
  m[3] = asin(x / 100) + asinf(y / 100);
  m[4] = acos(x / 100) + acosf(y / 100);
  m[5] = atan(x) + atanf(y);
  m[6] = exp(x / 9) + expf(y / 9);
  m[7] = log(x * x + 1) + logf(y * y + 1);
  m[8] = log10(x * x + 1) + log10f(y * y + 1);
  m[9] = round(x) + roundf(y);
  m[10] = pow(x * x, 0.3) + powf(y * y, 0.3f);
  m[11] = atan2(x, 2) + atan2f(y, 3);
  m[12] = fmod(x, 0.7) + fmodf(y, 0.7f);
  m[13] = sin(-0.0) + fmod(-4, 2);
  m[14] = pow(-8, 3) - powf(-2, 5);
  m[15] = round(-2.5) + round(2.5);
}
EXPORT(oip_run_task) void run(int32_t task) {
  if (task == 2) { P.events++; return; }
  if (task == 1) {
    P.slow++;
    clock_time_get(0, 0, &P.wall);
    random_get(P.noise, 8);
    return;
  }
  if (!(held & 1)) P.count++;
  P.run = P.eye;
  P.bits = (P.bits & 0x0f) | (P.count << 4);
  P.sint = P.count * 5;
  P.usint = P.integer;
  P.uint = P.count * 999;
  P.word = P.dword >> 3;
  P.udint = 4000000000u + P.count;
  P.out = P.real * 0.1f;
  P.lint = -9007199254740993ll - P.count;
  P.ulint = 18446744073709551615ull - P.count;
  P.lreal = P.lreal * 0.99 + P.real;
  P.time = now_ns();
  P.milli = now_ns() / 1000000;
  P.date = now_ns() + 86400000000000ll;
  P.text.length = 5;
  for (int i = 0; i < 5; i++) P.text.data[i] = 'a' + (P.count + i) % 26;
  P.after.length = P.count % 9;
  for (int i = 0; i < 9; i++) P.after.data[i] = '0' + i;
  P.table[P.count % 6] += P.integer;
  P.belts[P.count % 3].speed = P.count;
  P.belts[P.count % 3].on ^= 1;
  P.letter = 'A' + P.count % 26;
  P.flag = (P.count / 4) % 2;
  hidden += P.eye;
  calculate();
}
EXPORT(oip_force) void force(int32_t variable, int32_t element, int32_t bit, int32_t on) {
  P.told++;
  P.last[0] = variable; P.last[1] = element; P.last[2] = bit; P.last[3] = on;
  if (variable == 8) held = on ? held | 1 : held & ~1u;
}
