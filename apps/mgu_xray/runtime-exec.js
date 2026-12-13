'use strict';

const fs = require('fs');
const path = require('path');

function prepareRuntime(assets) {
    // OAP installs package files as data. The app quota also cannot hold a second copy of Xray.
    const uid = process.getuid();
    const directory = '/tmp/mgu-xray-' + uid;
    try { fs.mkdirSync(directory, 0o700); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
        throw new Error('Временная папка Xray недоступна.');
    }

    for (const name of ['xray', 'parent-exec']) {
        const target = path.join(directory, name);
        const temporary = target + '.new';
        try { fs.unlinkSync(temporary); } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        try {
            fs.copyFileSync(path.join(assets, name), temporary, fs.constants.COPYFILE_EXCL);
            fs.chmodSync(temporary, 0o700);
            fs.renameSync(temporary, target);
        } finally {
            try { fs.unlinkSync(temporary); } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
    }
    return { binary: path.join(directory, 'xray'), launcher: path.join(directory, 'parent-exec') };
}

module.exports = prepareRuntime;
