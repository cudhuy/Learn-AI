const express = require('express');
const puppeteer = require('puppeteer');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs').promises;
const cors = require('cors');
const path = require('path');
require('dotenv').config();

process.noDeprecation = true; // Thêm để tránh cảnh báo deprecation

const app = express();
const port = 3000;

app.use(express.json());
app.use(cors());

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);

function parseHtmlEntities(str) {
	return str.replace(/&#([0-9]{1,3});/gi, function (match, numStr) {
		var num = parseInt(numStr, 10);
		return String.fromCharCode(num);
	});
}

function padNumber(value) {
	return value.toString().padStart(2, '0');
}

const ignore = ['[Music]', 'foreign'];

async function getTopVideoUrlsForKeywords(keywords) {
	const browser = await puppeteer.launch({
		headless: true, // Đổi sang true để tăng hiệu suất (không mở browser GUI, chạy nhanh hơn và tiết kiệm tài nguyên)
		args: ['--no-sandbox', '--disable-setuid-sandbox'],
	});
	const page = await browser.newPage();

	const result = [];

	for (const keyword of keywords) {
		const url = `https://www.youtube.com/results?q=${encodeURIComponent(
			keyword,
		)}`;

		try {
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }); // Thêm timeout cụ thể để tránh treo vô hạn, tăng hiệu suất

			await page.waitForSelector('ytd-video-renderer', { timeout: 10000 }); // Giảm timeout selector để nhanh hơn

			const topVideoInfo = await page.evaluate((keyword) => {
				const videoElement = document.querySelector('ytd-video-renderer');
				const titleElement = videoElement.querySelector('#video-title');

				return {
					topic: keyword,
					title: titleElement?.innerText.trim() || '', // Thêm check null để tránh lỗi
					url: titleElement
						? `https://www.youtube.com${titleElement.getAttribute('href')}`
						: '',
				};
			}, keyword);

			result.push(topVideoInfo);
		} catch (error) {
			console.error(`Error navigating to ${url}: ${error.message}`);
		}
	}

	await browser.close();
	return result;
}

async function getTranscript(videoId) {
	try {
		const { data: html } = await axios.get(
			'https://www.youtube.com/watch?v=' + videoId,
		);
		let parts = html.match(
			/playerCaptionsTracklistRenderer":\{"captionTracks":\[\{"baseUrl":"(.*?)",/,
		);
		if (parts) {
			let [, url] = parts;
			url = url.replaceAll('\\u0026', '&');
			const { data: xml } = await axios.get(url);
			const $ = cheerio.load(xml);
			let transcriptText = '';
			$('transcript text').each((i, el) => {
				const $el = $(el);
				const text = parseHtmlEntities($el.text());
				if (ignore.includes(text)) return;
				const start = Number($el.attr('start'));
				const seconds = Math.floor(start % 60);
				const minutes = Math.floor((start / 60) % 60);
				const hours = Math.floor(start / 3600);
				const timestamp = [hours, minutes, seconds].map(padNumber).join(':');
				transcriptText += `${timestamp}\n${text}\n`;
			});
			console.log(transcriptText.length / 4);
			await fs.writeFile('transcript.txt', transcriptText, 'utf-8'); // Tích hợp lưu transcript vào file để dễ dàng quản lý và truy xuất
			// TODO: cache transcripts in file in case of failure (có thể mở rộng sau để cache theo videoId, ví dụ dùng một thư mục cache)
			return { text: transcriptText, id: videoId };
		} else {
			console.log('Captions not found...');
			return { text: '', id: videoId };
		}
	} catch (error) {
		console.error('Error fetching transcript:', error.message);
		return { text: '', id: videoId };
	}
}

async function summarizeTranscript(id, text, question) {
	if (!text) return { id, answer: '' };
	try {
		const system_message =
			'You are question answering & Coding Assistant bot for youtube video,The transcript you will be given has a timestamp on one line and the next line is the correspond text for that timestamp. This repeats for the whole transcript, Answer in Points and headings. The given transcript might include incorrect or wrong translations, always assume the speaker is talking about programming and correct the transcript accordingly.';

		const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

		const fullPrompt = `${system_message}\n\nThis is the Transcript: ${text}\n\n${question}`;

		const generationConfig = {
			maxOutputTokens: 2000, // Tăng để xử lý transcript dài, tránh cắt ngang output
		};

		const result = await model.generateContent({
			contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
			generationConfig,
		});

		const answer = result.response.text();
		console.log(answer);

		// Tích hợp lưu completion vào file JSON để dễ dàng quản lý và truy xuất
		const completionsDir = path.join(__dirname, 'completions');
		await fs.mkdir(completionsDir, { recursive: true }); // Tạo thư mục nếu chưa tồn tại để tránh lỗi
		await fs.writeFile(
			`${completionsDir}/${Date.now()}-${id}.json`,
			JSON.stringify({ content: answer }, null, 2),
			'utf-8',
		);

		return { id, answer };
	} catch (error) {
		if (error.response && error.response.data) {
			console.log(error.response.data);
		} else {
			console.log(error.message);
		}
		console.error('Error summarizing transcript:', error.message);
		return { id, answer: '' };
	}
}

app.post('/youtube/recommend-videos', async (req, res) => {
	const prompt = req.body.prompt;

	const systemMessage =
		'You are a Keyword/Search_phrases Bot. You are helping a user find the best learning path for a given request he wants to learn. They want to know the best resources to learn about this topic. They want to know the best tutorials and videos to watch. They want to know the best phrases to search for. They want to know the best learning path for a given topic on Youtube; the generated phrases or search_keywords should be in sequence and different from each other vastly to cover the entire depth of the topic as asked by the user. Generate Strictly 5 phrases only in an array separated by commas, give nothing else in response other than the array}';

	const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

	const fullPrompt = `${systemMessage}\n\nThe User\'s Request is: ${prompt}`;

	const generationConfig = {
		maxOutputTokens: 200,
	};

	try {
		const result = await model.generateContent({
			contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
			generationConfig,
		});

		const response = result.response.text();
		const learningKeywords = JSON.parse(response); // Thêm try-catch cho JSON.parse để tránh crash nếu response không phải array

		const videoResults = await getTopVideoUrlsForKeywords(learningKeywords);

		res.json(videoResults);
	} catch (error) {
		console.error('Error in recommend-videos:', error.message);
		res.status(500).json({ error: 'Failed to generate recommendations' });
	}
});

app.post('/api/AI/getTranscript', async (req, res) => {
	const { videoUrl } = req.body;
	if (!videoUrl) return res.status(400).json({ error: 'videoUrl is required' }); // Thêm validation để tăng hiệu suất và tránh lỗi
	const videoId = videoUrl.split('v=')[1]?.split('&')[0]; // Cải thiện extract videoId để xử lý URL phức tạp hơn
	const result = await getTranscript(videoId);
	res.json(result);
});

app.post('/api/AI/videoChat', async (req, res) => {
	const { id, text, question } = req.body;
	if (!id || !text || !question)
		return res
			.status(400)
			.json({ error: 'id, text, and question are required' }); // Thêm validation để tránh xử lý không cần thiết
	const result = await summarizeTranscript(id, text, question);
	res.json(result);
});

app.get('/', (req, res) => res.send('Hello World!, MyAPI is working'));
app.listen(port, () => console.log(`Server is running on port ${port}...`));
