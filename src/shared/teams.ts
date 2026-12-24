import type { MatchConfig, Team } from './cricket.ts';

// Teams and players are invented, so the simulator never makes up statistics about real people.
const chargers: Team = {
  name: 'Chennai Chargers', short: 'CHC',
  players: ['Arvind Raman', 'Nikhil Bhosle', 'Tejas Kulkarni', 'Imran Sheikh', 'Rohan Dsouza', 'Karthik Selvan',
    'Vivek Tomar', 'Sahil Bedi', 'Manoj Yadav', 'Prakash Nair', 'Dev Malhotra'],
};
const mavericks: Team = {
  name: 'Mumbai Mavericks', short: 'MUM',
  players: ['Yash Pradhan', 'Aditya Sawant', 'Farhan Qureshi', 'Siddharth Rane', 'Kunal Mehra', 'Joseph Thomas',
    'Harsh Vaghela', 'Ravi Teja', 'Omkar Jadhav', 'Bilal Ansari', 'Gurpreet Gill'],
};
const comets: Team = {
  name: 'Kolkata Comets', short: 'KOL',
  players: ['Anirban Sen', 'Subhajit Das', 'Pritam Roy', 'Nadeem Akhtar', 'Lokesh Pandey', 'Arnab Ghosh',
    'Deepak Mondal', 'Tanmay Bose', 'Shubham Jha', 'Rishi Kapadia', 'Mohit Saha'],
};
const falcons: Team = {
  name: 'Delhi Falcons', short: 'DEL',
  players: ['Varun Khanna', 'Ishaan Arora', 'Rahul Chauhan', 'Zaid Hussain', 'Abhishek Negi', 'Parth Goel',
    'Lakshay Dahiya', 'Naveen Rathi', 'Sunny Dhillon', 'Amit Bisht', 'Kabir Suri'],
};

export interface SeedMatch extends MatchConfig { title: string; venue: string; loops: boolean }

export const seedMatches = (demoOvers: number): SeedMatch[] => [
  { id: 'demo', title: 'Demo match', venue: 'Marina Ground, Chennai', overs: demoOvers, teams: [chargers, mavericks], loops: true },
  { id: 'kol-del', title: 'Exhibition match', venue: 'Riverside Oval, Kolkata', overs: 5, teams: [comets, falcons], loops: false },
];
