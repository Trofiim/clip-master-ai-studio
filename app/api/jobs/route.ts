import { NextResponse } from 'next/server';
export async function GET(){return NextResponse.json({jobs:[],message:'Очередь обработки пока не подключена.'});}
