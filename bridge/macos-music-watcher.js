'use strict';

ObjC.import('Foundation');

ObjC.registerSubclass({
	name: 'MPMusicPlayerObserver',
	methods: {
		'onPlayerInfo:': {
			types: ['void', ['id']],
			implementation: function (notification) {
				try {
					const userInfo = notification.userInfo;
					const info = userInfo ? ObjC.deepUnwrap(userInfo) : {};
					const line = JSON.stringify({ event: 'playerInfo', info: info }) + '\n';
					const data = $.NSString.stringWithString(line).dataUsingEncoding($.NSUTF8StringEncoding);
					$.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
				} catch (e) {
					// ignore serialization issues
				}
			},
		},
	},
});

const observer = $.MPMusicPlayerObserver.alloc.init;
$.NSDistributedNotificationCenter.defaultCenter.addObserverSelectorNameObject(
	observer,
	'onPlayerInfo:',
	'com.apple.Music.playerInfo',
	$(),
);

const readyLine = $.NSString.stringWithString('{"event":"ready"}\n').dataUsingEncoding($.NSUTF8StringEncoding);
$.NSFileHandle.fileHandleWithStandardOutput.writeData(readyLine);

$.NSRunLoop.currentRunLoop.run;
