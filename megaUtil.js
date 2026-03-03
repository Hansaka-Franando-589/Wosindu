const mega = require("megajs");
const fs = require("fs");

const upload = (filePath, fileName) => {
    return new Promise((resolve, reject) => {
        try {
            const storage = new mega.Storage({
                email: 'hansakafernando.mx@gmail.com',
                password: 'Hansaka123456',
                userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/42.0.2311.135 Safari/537.36 Edge/12.246"
            }, (err) => {
                if (err) {
                    reject(err);
                    return;
                }

                const readStream = fs.createReadStream(filePath);
                const uploadStream = storage.upload({
                    name: fileName,
                    allowUploadBuffering: true,
                });

                readStream.pipe(uploadStream);

                uploadStream.on("complete", (file) => {
                    file.link((err, url) => {
                        if (err) reject(err);
                        else {
                            storage.close();
                            resolve(url);
                        }
                    });
                });

                uploadStream.on("error", reject);
                readStream.on("error", reject);
            });

            storage.on("error", reject);
        } catch (err) {
            reject(err);
        }
    });
};

const download = (url) => {
    return new Promise((resolve, reject) => {
        try {
            // mega URL format reconstruct
            const megaUrl = url.includes('mega.nz') ? url : `https://mega.nz/file/${url}`;
            const file = mega.File.fromURL(megaUrl);

            file.loadAttributes((err) => {
                if (err) {
                    reject(err);
                    return;
                }

                file.downloadBuffer((err, buffer) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(buffer);
                    }
                });
            });
        } catch (err) {
            reject(err);
        }
    });
};

module.exports = {
    upload,
    download
};
