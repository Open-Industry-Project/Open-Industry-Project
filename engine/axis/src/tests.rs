use super::*;

fn request(cmd: i32) -> Input {
    Input {
        cmd,
        position: 5.,
        velocity: 20.,
        acc: 100.,
        dec: 100.,
        buffered: false,
    }
}

#[test]
fn profile_replans_once_per_scan_and_starts_buffered_moves_in_order() {
    let mut channel = Channel::default();
    let mut call =
        |tick: u32, input| channel.call(f64::from(tick) * 100_000_000., input, Limits::default());
    assert_eq!(call(0, request(3)).ids[0], -1);
    assert!(call(0, request(1)).powered);
    assert_eq!(call(0, request(3)).ids, [1, 1, 0, 0, -1]);
    assert_eq!(call(1, request(0)).x, 0.5);
    let reversed = call(
        1,
        Input {
            position: -5.,
            ..request(3)
        },
    );
    assert_eq!((reversed.x, reversed.v), (-0.5, -10.));
    assert_eq!(
        call(
            1,
            Input {
                buffered: true,
                ..request(4)
            }
        )
        .ids,
        [3, 2, 0, 3, 3]
    );
    let next = call(6, request(0));
    assert_eq!((next.x, next.v, next.ids), (-5., 0., [0, 3, 2, 0, -1]));
    assert_eq!(call(7, request(0)).x, -4.5);
    let end = call(12, request(0));
    assert_eq!((end.x, end.v, end.state, end.ids[2]), (0., 0., 1, 3));
}

#[test]
fn home_stop_and_limits_preserve_scan_order() {
    let mut channel = Channel::default();
    let mut call = |tick: u32, cmd| {
        channel.call(
            f64::from(tick) * 50_000_000.,
            request(cmd),
            Limits::new(true, 7., -7., 0.),
        )
    };
    call(0, 1);
    assert_eq!(call(1, 10).state, 2);
    let home = call(2, 0);
    assert!(home.homed);
    assert_eq!(home.x, 5.);
    assert_eq!(call(2, 5).x, 5.);
    assert_eq!(call(3, 0).x, 5.125);
    assert_eq!(call(4, 7).state, 6);
    assert_eq!(call(5, 3).ids[0], -3);
    assert_eq!(call(5, 8).state, 1);
    call(6, 5);
    for tick in 7..20 {
        let sample = call(tick, 0);
        assert!(sample.x <= 7.);
    }
    let stopped = call(20, 0);
    assert_eq!((stopped.v, stopped.error, stopped.state), (0., 6, 7));
    assert_eq!(call(20, 3).ids[0], -2);
    assert_eq!(call(20, 9).state, 1);
    assert_eq!(call(20, 2).state, 0);
}

#[test]
fn checkpoints_restore_same_scan_commands_and_pending_moves() {
    let mut original = Channels::default();
    let mut branch = Channels::default();
    let call = |axes: &mut Channels, tick: u32, cmd| {
        let input = Input {
            buffered: cmd == 4,
            ..request(cmd)
        };
        axes.call(8, f64::from(tick) * 100_000_000., input, Limits::default())
            .unwrap()
    };
    call(&mut original, 0, 1);
    call(&mut original, 0, 3);
    call(&mut original, 1, 4);
    call(&mut original, 1, 4);
    let checkpoint = original.capture();
    branch.restore(&checkpoint).unwrap();
    assert!(branch.restore(&checkpoint[..checkpoint.len() - 1]).is_err());
    assert_eq!(branch.capture(), checkpoint);
    for tick in 1..25 {
        let cmd = if tick == 1 { 4 } else { 0 };
        assert_eq!(call(&mut original, tick, cmd), call(&mut branch, tick, cmd));
    }
    assert_eq!(call(&mut branch, 25, 0).x, 20.);
}
